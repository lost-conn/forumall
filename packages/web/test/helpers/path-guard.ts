/**
 * Finds paths in the web client's source that a value could change: the path
 * given to an `OfscpClient` request must be constant or built with `apiPath`
 * (plus a query from `URLSearchParams`), no other template may put a value into
 * a path, and a route parameter must be read with `routeParam`.
 *
 * It follows `const`s and functions' path parameters to their callers, and
 * reports whatever it cannot follow.
 */
import { dirname, join } from "node:path";
import ts from "typescript";

/** `OfscpClient` methods by the position of their path argument. */
const PATH_ARGUMENT = new Map([
  ["get", 0],
  ["post", 0],
  ["patch", 0],
  ["put", 0],
  ["delete", 0],
  ["postBinary", 0],
  ["request", 1],
  ["buildRequest", 1],
]);

/** Dev-only hooks on `globalThis` whose whole path the caller (a test) writes. */
const DEV_HOOKS = "main.tsx";

/** What the guard says of the program made of `roots`. */
export interface PathReport {
  /** `file:line text` of each finding. */
  problems: string[];
  /** How many `OfscpClient` requests were judged. */
  requests: number;
}

/** A program over the web package's own configuration, with `extra` in-memory files in `src/`. */
export function checkPaths(webDir: string, extra: Record<string, string> = {}): PathReport {
  const configPath = join(webDir, "tsconfig.json");
  const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dirname(configPath));
  const src = join(webDir, "src");
  const added = new Map(Object.entries(extra).map(([name, text]) => [join(src, name), text]));
  const host = ts.createCompilerHost(parsed.options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (f) => added.has(f) || fileExists(f);
  host.readFile = (f) => added.get(f) ?? readFile(f);
  host.getSourceFile = (f, version, ...rest) => {
    const text = added.get(f);
    return text === undefined
      ? getSourceFile(f, version, ...rest)
      : ts.createSourceFile(f, text, version, true);
  };
  const files = parsed.fileNames.filter((f) => f.startsWith(`${src}/`));
  const program = ts.createProgram([...files, ...added.keys()], parsed.options, host);
  const only = added.size > 0 ? (f: string) => added.has(f) : (f: string) => files.includes(f);
  return judge(program, src, only);
}

function judge(program: ts.Program, src: string, judged: (file: string) => boolean): PathReport {
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().filter((f) => judged(f.fileName));
  const problems = new Set<string>();
  let requests = 0;

  function report(node: ts.Node): void {
    const file = node.getSourceFile();
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    problems.add(`${file.fileName.slice(src.length + 1)}:${line} ${node.getText()}`);
  }

  function declarationOf(node: ts.Node): ts.Declaration | undefined {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol?.declarations?.[0];
  }

  /** The initializer of the `const` that `node` names. */
  function constOf(node: ts.Identifier): ts.Expression | undefined {
    const declaration = declarationOf(node);
    if (!declaration || !ts.isVariableDeclaration(declaration)) return undefined;
    const isConst = (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0;
    return isConst ? declaration.initializer : undefined;
  }

  function unwrap(node: ts.Expression): ts.Expression {
    return ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node;
  }

  /** Whether `node` is the text of a `URLSearchParams`. */
  function isQuery(given: ts.Expression): boolean {
    const node = unwrap(given);
    if (ts.isIdentifier(node)) {
      const value = constOf(node);
      return value !== undefined && isQuery(value);
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
    const { expression, name } = node.expression;
    const type = checker.getTypeAtLocation(expression);
    return name.text === "toString" && type.symbol?.name === "URLSearchParams";
  }

  /** Whether `node` is `cond ? `?${query}` : ""`, or `""`, or a template of only a query. */
  function isOptionalQuery(given: ts.Expression): boolean {
    const node = unwrap(given);
    if (ts.isConditionalExpression(node)) {
      return isOptionalQuery(node.whenTrue) && isOptionalQuery(node.whenFalse);
    }
    if (ts.isStringLiteralLike(node)) return node.text === "" || node.text.startsWith("?");
    return ts.isTemplateExpression(node) && node.head.text === "?" && holdsOnlyQueries(node, true);
  }

  /** Whether no value in the template can change the path it writes. */
  function holdsOnlyQueries(node: ts.TemplateExpression, afterMark = false): boolean {
    let inQuery = afterMark || node.head.text.includes("?");
    return node.templateSpans.every(({ expression, literal }) => {
      const safe = inQuery
        ? isQuery(expression)
        : isPath(expression) || isOptionalQuery(expression);
      inQuery ||= literal.text.includes("?");
      return safe;
    });
  }

  /** Whether `node` is a path no value can change. */
  function isPath(given: ts.Expression): boolean {
    const node = unwrap(given);
    if (ts.isStringLiteralLike(node)) return true;
    if (ts.isTaggedTemplateExpression(node)) return isApiPath(node.tag);
    if (ts.isConditionalExpression(node)) return isPath(node.whenTrue) && isPath(node.whenFalse);
    if (ts.isTemplateExpression(node)) return holdsOnlyQueries(node);
    if (!ts.isIdentifier(node)) return false;
    const value = constOf(node);
    if (value) return isPath(value);
    return isPathParameter(declarationOf(node));
  }

  function isApiPath(tag: ts.Node): boolean {
    const declaration = declarationOf(tag);
    return (
      declaration !== undefined &&
      ts.isFunctionDeclaration(declaration) &&
      declaration.name?.text === "apiPath" &&
      declaration.getSourceFile().fileName.endsWith("/shared/src/api-path.ts")
    );
  }

  /** Whether every caller of a named function gives this parameter a path. */
  function isPathParameter(declaration: ts.Declaration | undefined): boolean {
    if (!declaration || !ts.isParameter(declaration)) return false;
    const fn = declaration.parent;
    if (!ts.isFunctionDeclaration(fn) || !fn.name) return false;
    const index = fn.parameters.indexOf(declaration);
    const name = fn.name.text;
    let safe = true;
    for (const source of sources) {
      visit(source, (node) => {
        if (!ts.isIdentifier(node) || node.text !== name || node === fn.name) return;
        if (declarationOf(node) !== fn || ts.isImportSpecifier(node.parent)) return;
        const { parent } = node;
        const argument =
          ts.isCallExpression(parent) && parent.expression === node
            ? parent.arguments[index]
            : undefined;
        if (!argument || !isPath(argument)) {
          report(argument ?? node);
          safe = false;
        }
      });
    }
    return safe;
  }

  /** The position of the path argument if `name` names an `OfscpClient` request method. */
  function requestMethod(name: ts.Node): number | undefined {
    const declaration = declarationOf(name);
    if (!declaration || !ts.isMethodDeclaration(declaration)) return undefined;
    const owner = declaration.parent;
    if (!ts.isClassDeclaration(owner) || owner.name?.text !== "OfscpClient") return undefined;
    return PATH_ARGUMENT.get(declaration.name.getText());
  }

  function checkRequest(name: ts.Node, access: ts.Node): void {
    const index = requestMethod(name);
    if (index === undefined) return;
    const file = name.getSourceFile().fileName;
    const call = access.parent;
    // Not called here (aliased, passed on): its path cannot be followed.
    if (!ts.isCallExpression(call) || call.expression !== access) {
      report(access);
      return;
    }
    const path = call.arguments[index];
    requests++;
    if (path && isPath(path)) return;
    // The client's own verbs pass their caller's path on.
    if (file === join(src, "lib/ofscp-client.ts") && path?.getText() === "path") return;
    if (file === join(src, DEV_HOOKS) && path?.getText() === "path") return;
    report(path ?? call);
  }

  /** A template that writes a path, alone or after an origin, other than as an `apiPath`. */
  function checkTemplate(node: ts.TemplateExpression): void {
    if (ts.isTaggedTemplateExpression(node.parent)) return;
    if (/^\/[\w.]/.test(node.head.text) && !holdsOnlyQueries(node)) report(node);
    const texts = node.templateSpans.map(({ literal }) => literal.text);
    if (texts.slice(0, -1).some((text) => /^\/\w[\w./-]*\/$/.test(text))) report(node);
  }

  function checkConcatenation(node: ts.BinaryExpression): void {
    if (node.operatorToken.kind !== ts.SyntaxKind.PlusToken) return;
    const left = unwrap(node.left);
    const path = ts.isStringLiteralLike(left) && /^\/[\w.]/.test(left.text);
    if (path || (ts.isTaggedTemplateExpression(left) && isApiPath(left.tag))) report(node);
  }

  /** `useParams()`'s properties are read only as `routeParam(params.x)`. */
  function checkParams(node: ts.CallExpression): void {
    if (!ts.isIdentifier(node.expression) || node.expression.text !== "useParams") return;
    const holder = node.parent;
    if (!ts.isVariableDeclaration(holder) || !ts.isIdentifier(holder.name)) {
      report(node);
      return;
    }
    const { name } = holder;
    visit(node.getSourceFile(), (use) => {
      if (!ts.isIdentifier(use) || use === name || use.text !== name.text) return;
      if (declarationOf(use) !== holder) return;
      const read = use.parent;
      const call = read.parent;
      const decoded =
        ts.isPropertyAccessExpression(read) &&
        ts.isCallExpression(call) &&
        call.expression.getText() === "routeParam";
      if (!decoded) report(read);
    });
  }

  function visit(node: ts.Node, use: (node: ts.Node) => void): void {
    use(node);
    ts.forEachChild(node, (child) => visit(child, use));
  }

  for (const source of sources) {
    visit(source, (node) => {
      if (ts.isPropertyAccessExpression(node)) checkRequest(node.name, node);
      else if (ts.isElementAccessExpression(node)) checkRequest(node.argumentExpression, node);
      else if (ts.isBindingElement(node)) {
        const key = node.propertyName ?? node.name;
        const owner = checker.getTypeAtLocation(node.parent).symbol?.name;
        if (owner === "OfscpClient" && PATH_ARGUMENT.has(key.getText())) report(node);
      } else if (ts.isTemplateExpression(node)) checkTemplate(node);
      else if (ts.isBinaryExpression(node)) checkConcatenation(node);
      else if (ts.isCallExpression(node)) checkParams(node);
    });
  }
  return { problems: [...problems], requests };
}
