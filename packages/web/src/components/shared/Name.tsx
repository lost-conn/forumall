/**
 * A name shown in markup (spec §5.1.1): a person's display name, nickname or
 * handle, or a group's name, in a `<bdi>` so that it cannot reorder the text
 * around it, with its control characters shown as U+FFFD (`lib/names.ts`).
 * Every name a view shows goes through this component, or through
 * `isolatedName` where markup cannot go (attributes, built strings).
 */
import type { Component } from "solid-js";
import { shownName } from "../../lib/names.ts";

export const Name: Component<{ name: string; class?: string; testid?: string }> = (props) => (
  <bdi class={props.class} data-testid={props.testid}>
    {shownName(props.name)}
  </bdi>
);
