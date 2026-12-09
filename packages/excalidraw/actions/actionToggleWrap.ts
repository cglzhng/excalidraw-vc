import { KEYS, matchKey } from "@excalidraw/common";

import { elementChangeOps } from "../versionLog/elementChangeOps";

import { register } from "./register";

export const actionToggleWrap = register({
  name: "toggleWrap",
  label: "labels.toggleWrap",
  trackEvent: { category: "element" },
  // texts bound and freed, and frame membership, as `raw`; the arrows a
  // removed container held are bound to what replaces it
  versionLog: elementChangeOps("binding"),
  predicate: (elements, appState, _, app) =>
    app.scene.getSelectedElements(appState).length > 0,
  perform: (elements, appState, _, app) => app.wrap.toggle(elements, appState),
  keyTest: (event, appState, elements, app) =>
    !event[KEYS.CTRL_OR_CMD] &&
    !event.altKey &&
    !event.shiftKey &&
    matchKey(event, KEYS.W) &&
    app.scene.getSelectedElements(appState).length > 0,
});
