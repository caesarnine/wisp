import { deviceState, tabState } from "../utils/storage";
import { getEffortOptionsFor } from "../api";
import type { DriverDescriptor } from "../types";
import type { Choice, Destination } from "./WorkspacePicker";

// A not-yet-sent objective belongs to this tab. A saved selection is context
// for the prompt, never a grant to edit another folder or an action to replay.
interface ObjectiveContext {
  environment?: { id: string; revision: number };
  node: string;
  host?: string;
  folders: Destination[];
  projectId: string;
  choice: Choice;
}

const key = "wisp.new-context";
export function readObjective(): ObjectiveContext | undefined {
  try {
    const saved = JSON.parse(tabState.getItem(key) || "null");
    if (
      saved?.node &&
      saved.choice?.driver &&
      Array.isArray(saved.folders) &&
      saved.folders.every((w: Destination) => w?.node && w.path)
    )
      return saved;
  } catch {
    /* An inaccessible or corrupt selection should not prevent starting. */
  }
}

export function rememberObjective(context?: ObjectiveContext) {
  try {
    if (!context) tabState.removeItem(key);
    else tabState.setItem(key, JSON.stringify(context));
  } catch {
    /* Keep the current in-memory selection. */
  }
}

function modelKey(node: string, driver: string) {
  return "wisp.model." + node + "." + driver;
}

// Keep model and effort preferences per machine and driver. Privileged
// approval modes are never copied from one objective to the next.
export function rememberAgent(node: string, choice: Choice) {
  try {
    deviceState.setItem("wisp.driver." + node, choice.driver);
    deviceState.setItem("wisp.last-host", node);
    deviceState.setItem(
      modelKey(node, choice.driver),
      JSON.stringify({ model: choice.model, effort: choice.effort })
    );
  } catch {
    /* Browsing without persistent preferences is supported. */
  }
}

export function launchChoice(node: string, agent: DriverDescriptor, mode: string, intent?: Choice): Choice {
  let selection: Partial<Choice> = intent || {};
  if (!intent) {
    try {
      selection = JSON.parse(deviceState.getItem(modelKey(node, agent.name)) || "{}") || {};
    } catch {
      /* Use the host's default. */
    }
  }
  // Keep the exact preference if a refresh removes the model. The caller
  // offers a replacement explicitly instead of launching Automatic.
  const model = typeof selection.model === "string" ? selection.model : "";
  const levels = getEffortOptionsFor(agent, model).levels;
  const effort =
    (model || !selection.model) && levels.includes(selection.effort || "") ? selection.effort! : "";
  return { driver: agent.name, model, effort, mode };
}
