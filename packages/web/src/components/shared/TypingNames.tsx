/**
 * Who is typing, as the channel and DM typing lines say it, each name isolated
 * (§5.1.1, `Name`): "A is typing…", "A and B are typing…", "3 people are typing…".
 */
import { type Component, Match, Switch } from "solid-js";
import { Name } from "./Name.tsx";

export const TypingNames: Component<{ names: readonly string[] }> = (props) => (
  <Switch fallback={<>{props.names.length} people are typing…</>}>
    <Match when={props.names.length === 1}>
      <Name name={props.names[0] ?? ""} /> is typing…
    </Match>
    <Match when={props.names.length === 2}>
      <Name name={props.names[0] ?? ""} /> and <Name name={props.names[1] ?? ""} /> are typing…
    </Match>
  </Switch>
);
