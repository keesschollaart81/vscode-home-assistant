import { MessageConnection } from "vscode-jsonrpc";
import {
  ConfigurationRequest,
  DidChangeConfigurationNotification,
  DidChangeConfigurationParams,
} from "vscode-languageserver-protocol";
import * as vscode from "vscode";
import { State } from "vscode-languageclient";
import { AuthManager } from "./manager";

/**
 * Middleware to intercept configuration requests and inject token and URL from SecretStorage
 */
export class AuthMiddleware {
  private static outputChannel: vscode.OutputChannel;
  /** Connections the middleware is installed on: it wraps their send functions only once */
  private static readonly installedConnections = new WeakSet<object>();
  private constructor(private readonly context: vscode.ExtensionContext) {}

  /**
   * Get or create debug output channel
   */
  private static getOutputChannel(): vscode.OutputChannel {
    if (!AuthMiddleware.outputChannel) {
      AuthMiddleware.outputChannel = vscode.window.createOutputChannel("Home Assistant Auth");
    }
    return AuthMiddleware.outputChannel;
  }

  /**
   * Log a debug message with timestamp
   */
  private static log(message: string): void {
    const timestamp = new Date().toISOString().replace("T", " ").replace(/\..+/, "");
    const formattedMessage = `[${timestamp}] ${message}`;
    console.log(formattedMessage);
    AuthMiddleware.getOutputChannel().appendLine(formattedMessage);
  }

  /**
   * Installs the middleware on the client's connection each time the client starts the
   * server. The client opens a new connection for each start, including the restart after the
   * server crashed, and the token and URL reach the server only through this middleware (the
   * client doesn't wait for the async initializationOptions): without it a restarted server
   * stays "Not Configured".
   */
  public static installOnEveryStart(
    context: vscode.ExtensionContext,
    client: {
      onDidChangeState: (listener: (event: { newState: State }) => void) => vscode.Disposable;
    },
  ): vscode.Disposable {
    return client.onDidChangeState((event) => {
      if (event.newState !== State.Running) {
        return;
      }
      // The connection is private to the client
      const connection = (client as unknown as { _connection?: MessageConnection })._connection;
      if (connection === undefined) {
        AuthMiddleware.log("The language client is running without a connection");
        return;
      }
      AuthMiddleware.install(context, connection).catch((error: unknown) =>
        AuthMiddleware.log(`Failed to install the auth middleware: ${String(error)}`),
      );
    });
  }

  /**
   * Install the auth middleware on a language client connection
   * @param context Extension context
   * @param connection The client's message connection
   */
  public static async install(
    context: vscode.ExtensionContext,
    connection: MessageConnection
  ): Promise<void> {
    // The language client opens a new connection each time it starts the server, so this
    // runs for each one (see extension.ts), and once per connection
    if (AuthMiddleware.installedConnections.has(connection)) {
      return;
    }
    AuthMiddleware.installedConnections.add(connection);

    const middleware = new AuthMiddleware(context);
    
    AuthMiddleware.log("Installing auth middleware on connection");
    
    // Override the original request handler
    const originalSendRequest = connection.sendRequest;
    connection.sendRequest = async function(type: any, ...params: any[]): Promise<any> {
      const typeStr = typeof type === "string" ? type : type?.method || String(type);
      AuthMiddleware.log(`Sending request type: ${typeStr}`);
      
      if (type === ConfigurationRequest.type) {
        return middleware.handleConfigurationRequest(
          originalSendRequest.bind(connection),
          type,
          ...params
        );
      }
      
      return originalSendRequest.apply(connection, [type, ...params]);
    };
    
    // Override the original notification handler
    const originalSendNotification = connection.sendNotification;
    connection.sendNotification = async function(type: any, ...params: any[]): Promise<void> {
      const typeStr = typeof type === "string" ? type : type?.method || String(type);
      AuthMiddleware.log(`Sending notification type: ${typeStr}`);
      
      if (type === DidChangeConfigurationNotification.type) {
        return middleware.handleDidChangeConfigurationNotification(
          originalSendNotification.bind(connection),
          type,
          ...params
        );
      }
      
      return originalSendNotification.apply(connection, [type, ...params]);
    };
    
    AuthMiddleware.log("Auth middleware successfully installed");
    
    // Immediately send configuration update with the token and URL
    await middleware.sendInitialConfiguration(connection);
  }
  
  /**
   * Move a token or URL from the user settings.json to SecretStorage. Workspace settings are
   * never migrated: they belong to that workspace.
   */
  private async migrateUserSettings(): Promise<void> {
    try {
      if (await AuthManager.migrateTokenFromSettings(this.context)) {
        AuthMiddleware.log("Migrated the token from user settings to SecretStorage");
      }
      if (await AuthManager.migrateUrlFromSettings(this.context)) {
        AuthMiddleware.log("Migrated the URL from user settings to SecretStorage");
      }
    } catch (error) {
      AuthMiddleware.log(`Failed to migrate user settings to SecretStorage: ${error.message}`);
    }
  }

  /**
   * Send initial configuration with token and URL to ensure it's available immediately
   */
  private async sendInitialConfiguration(connection: MessageConnection): Promise<void> {
    try {
      AuthMiddleware.log("Sending initial configuration with token and URL");
      
      const credentials = await AuthManager.resolveConnection(this.context);
      const token = credentials.token?.value;

      if (!token) {
        AuthMiddleware.log("No token available for initial configuration");
        return;
      }

      const hostUrl = credentials.url?.value;

      if (!hostUrl) {
        AuthMiddleware.log("No server URL available for initial configuration");
        return;
      }

      const config = vscode.workspace.getConfiguration("vscode-ha-config");
        
      // Create configuration object
      const settings = {
        "vscode-ha-config": {
          longLivedAccessToken: token,
          hostUrl: hostUrl,
          ignoreCertificates: config.get<boolean>("ignoreCertificates") || false,
          // Adding a timestamp to ensure the configuration is seen as "new" by the server
          configTimestamp: Date.now()
        }
      };
      
      // Send configuration notification
      AuthMiddleware.log(`Sending initial configuration with token (length: ${token.length}) and URL (${hostUrl})`);
      
      // Create notification params
      const params: DidChangeConfigurationParams = {
        settings: settings
      };
      
      // Send notification
      await connection.sendNotification(DidChangeConfigurationNotification.type, params);
      AuthMiddleware.log("Initial configuration with token and URL sent");
      
      // Wait a bit and send again to ensure it's received after server is fully initialized
      setTimeout(async () => {
        try {
          AuthMiddleware.log("Sending follow-up configuration to ensure token and URL are set");
          settings["vscode-ha-config"].configTimestamp = Date.now();
          await connection.sendNotification(DidChangeConfigurationNotification.type, { settings });
          AuthMiddleware.log("Follow-up configuration with token and URL sent");
        } catch (followupError) {
          AuthMiddleware.log(`Error sending follow-up configuration: ${followupError.message}`);
        }
      }, 2000);
    } catch (error) {
      AuthMiddleware.log(`Error sending initial configuration: ${error.message}`);
    }
  }
  
  /**
   * Handle configuration request and inject the token and URL from AuthManager
   */
  private async handleConfigurationRequest(
    originalSendRequest: (type: any, ...params: any[]) => Promise<any>,
    type: any,
    ...params: any[]
  ): Promise<any> {
    AuthMiddleware.log("Handling configuration request");
    const result = await originalSendRequest(type, ...params);

    if (Array.isArray(result)) {
      for (const item of result) {
        if (item && typeof item === "object" && "vscode-ha-config" in item) {
          const credentials = await AuthManager.resolveConnection(this.context);
          const token = credentials.token?.value;
          const url = credentials.url?.value;

          if (!item["vscode-ha-config"]) {
            item["vscode-ha-config"] = {};
          }

          // Always replace both values, so the server never pairs a raw workspace setting
          // with a token from somewhere else
          item["vscode-ha-config"].longLivedAccessToken = token ?? "";
          item["vscode-ha-config"].hostUrl = url ?? "";
          if (token) {
            AuthMiddleware.log(`Injecting token (length: ${token.length}) into configuration`);
          } else {
            AuthMiddleware.log("WARNING: No token found for configuration item");
          }
          if (url) {
            AuthMiddleware.log(`Injecting URL (${url}) into configuration`);
          }

          await this.migrateUserSettings();
        }
      }
    }
    return result;
  }
  
  /**
   * Handle configuration notification and inject the token and URL from AuthManager
   */
  private async handleDidChangeConfigurationNotification(
    originalSendNotification: (type: any, ...params: any[]) => Promise<void>,
    type: any,
    ...params: any[]
  ): Promise<void> {
    AuthMiddleware.log("Handling configuration notification");
    
    if (params.length > 0) {
      const notification = params[0] as DidChangeConfigurationParams;
      if (notification && notification.settings) {
        // Ensure the vscode-ha-config settings object exists
        if (!notification.settings["vscode-ha-config"]) {
          notification.settings["vscode-ha-config"] = {};
          AuthMiddleware.log("Created missing vscode-ha-config settings object in notification");
        }
        
        const credentials = await AuthManager.resolveConnection(this.context);
        const token = credentials.token?.value;
        const url = credentials.url?.value;

        // Always replace both values, so the server never pairs a raw workspace setting
        // with a token from somewhere else
        notification.settings["vscode-ha-config"].longLivedAccessToken = token ?? "";
        notification.settings["vscode-ha-config"].hostUrl = url ?? "";
        if (token) {
          AuthMiddleware.log(`Injecting token (length: ${token.length}) into notification`);
        } else {
          AuthMiddleware.log("WARNING: No token found for notification");
        }
        if (url) {
          AuthMiddleware.log(`Injecting URL (${url}) into notification`);
        }

        await this.migrateUserSettings();
      }
    }
    
    return originalSendNotification(type, ...params);
  }
}
