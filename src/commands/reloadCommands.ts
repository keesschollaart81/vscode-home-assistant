import * as vscode from "vscode";
import type { CommandMappings } from "../extension";
import type {
  ReloadAction,
  ReloadActionsResult,
} from "../language-service/src/home-assistant/reloadActions";
import { callService, callServiceAndReport, RequestSender } from "./callService";

/**
 * Register all reload related commands
 * @param context The extension context
 * @param commandMappings The command mappings defined in the extension
 * @param client The language client to send requests to
 */
export function registerReloadCommands(
  context: vscode.ExtensionContext,
  commandMappings: CommandMappings[],
  client: RequestSender,
): void {
  // Register each command mapping
  commandMappings
    .filter((mapping) => mapping.commandId.toLowerCase().includes("reload"))
    .forEach((mapping) => {
      context.subscriptions.push(
        vscode.commands.registerCommand(mapping.commandId, () =>
          callServiceAndReport(client, mapping),
        ),
      );
    });

  context.subscriptions.push(
    vscode.commands.registerCommand("vscode-ha-config.inputReload", () => reloadInputs(client)),
    vscode.commands.registerCommand("vscode-ha-config.showReloadIntegrations", () =>
      showReloadIntegrations(client),
    ),
  );
}

/** The reload actions Home Assistant has, or undefined, with an error shown, if it can't be asked */
async function getReloadActions(client: RequestSender): Promise<ReloadAction[] | undefined> {
  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: "Home Assistant: getting the integrations that can be reloaded",
    },
    async (): Promise<ReloadActionsResult> => {
      try {
        return await client.sendRequest<ReloadActionsResult>("getReloadActions");
      } catch (error) {
        return { success: false, error: error.message };
      }
    },
  );
  if (result.success === false) {
    void vscode.window.showErrorMessage(
      `Can't get the integrations to reload from Home Assistant: ${result.error}`,
    );
    return undefined;
  }
  return result.actions;
}

/** Reloads the input helpers Home Assistant has */
export async function reloadInputs(client: RequestSender): Promise<void> {
  const actions = await getReloadActions(client);
  if (!actions) {
    return;
  }
  const inputs = actions.filter(
    ({ domain, service }) => domain.startsWith("input_") && service === "reload",
  );
  if (inputs.length === 0) {
    void vscode.window.showInformationMessage("Home Assistant has no inputs to reload.");
    return;
  }
  const failures: string[] = [];
  await Promise.all(
    inputs.map(async (action) => {
      const result = await callService(client, action);
      if (result.success === false) {
        failures.push(`${action.domain}: ${result.error}`);
      }
    }),
  );
  if (failures.length > 0) {
    void vscode.window.showErrorMessage(
      `Reloading Home Assistant inputs failed for ${failures.join("; ")}`,
    );
  } else {
    void vscode.window.showInformationMessage("Home Assistant inputs reload called!");
  }
}

export interface ReloadMenuItem extends vscode.QuickPickItem {
  action: ReloadAction;
}

/** The entries of the menu, sorted by name. "Reload all" is left out: it's a command of its own */
export function reloadMenuItems(actions: ReloadAction[]): ReloadMenuItem[] {
  return actions
    .filter(({ domain, service }) => !(domain === "homeassistant" && service === "reload_all"))
    .map((action) => ({
      label: reloadActionName(action),
      description: `${action.domain}.${action.service}`,
      action,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Shows a menu with the reload actions Home Assistant has, and calls the one chosen
 * @param client The language client to send requests to
 */
export async function showReloadIntegrations(client: RequestSender): Promise<void> {
  const actions = await getReloadActions(client);
  if (!actions) {
    return;
  }
  const selected = await vscode.window.showQuickPick(reloadMenuItems(actions), {
    placeHolder: "Select integration to reload",
    matchOnDescription: true,
  });
  if (selected) {
    await callServiceAndReport(client, selected.action);
  }
}

// Names that can't be made from the action
const actionNames: Record<string, string> = {
  "frontend.reload_themes": "Themes",
  "homeassistant.reload_core_config": "Core configuration",
  "homeassistant.reload_custom_templates": "Custom Jinja2 templates",
  "lovelace.reload_resources": "Dashboard resources",
};
const domainNames: Record<string, string> = {
  homekit: "HomeKit",
  knx: "KNX",
  min_max: "Min/Max",
  mqtt: "MQTT",
  rest: "REST",
  rest_command: "REST command",
};

/** "generic_thermostat.reload" is "Generic thermostat", "scheduler.reload_storage" "Scheduler: storage" */
function reloadActionName({ domain, service }: ReloadAction): string {
  const spaced = domain.replace(/_/g, " ");
  const name = domainNames[domain] ?? spaced.charAt(0).toUpperCase() + spaced.slice(1);
  const what = service.replace(/^reload_?/, "").replace(/_/g, " ");
  return actionNames[`${domain}.${service}`] ?? (what ? `${name}: ${what}` : name);
}
