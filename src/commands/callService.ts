import * as vscode from "vscode";
import type { ServiceCallResult } from "../language-service/src/home-assistant/reloadActions";

/** The part of the language client the commands use */
export interface RequestSender {
  sendRequest<T>(method: string, params?: unknown): Promise<T>;
}

export interface ServiceCall {
  domain: string;
  service: string;
  serviceData?: { [key: string]: any };
}

/** Has the language server call a service, showing in the status bar that it's under way */
export async function callService(
  client: RequestSender,
  { domain, service, serviceData }: ServiceCall,
): Promise<ServiceCallResult> {
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: `Home Assistant: calling ${domain}.${service}`,
    },
    async () => {
      try {
        return await client.sendRequest<ServiceCallResult>("callService", {
          domain,
          service,
          serviceData,
        });
      } catch (error) {
        return { success: false, error: error.message, connectionLost: false };
      }
    },
  );
}

/**
 * Calls a service and shows how it went. With restarts, the service stops Home Assistant, so a
 * connection that ends before the answer isn't a failure.
 */
export async function callServiceAndReport(
  client: RequestSender,
  call: ServiceCall,
  { restarts = false }: { restarts?: boolean } = {},
): Promise<void> {
  const name = `${call.domain}.${call.service}`;
  const result = await callService(client, call);
  if (result.success === true) {
    void vscode.window.showInformationMessage(`Home Assistant service ${name} called!`);
  } else if (restarts && result.connectionLost) {
    void vscode.window.showInformationMessage(
      `Home Assistant stopped answering after ${name} was sent, which is normal while it restarts.`,
    );
  } else {
    void vscode.window.showErrorMessage(`Home Assistant service ${name} failed: ${result.error}`);
  }
}
