import { DidChangeConfigurationParams } from "vscode-languageserver-protocol";
import * as vscodeUri from "vscode-uri";

export interface IConfigurationService {
  isConfigured: boolean;
  token?: string;
  url?: string;
  ignoreCertificates: boolean;
  disableAutomaticFileAssociation: boolean;
  autoRenderTemplates: boolean;
  /** Trust the CAs the operating system trusts, as well as Node's own */
  useSystemCertificates: boolean;
  /** Have the connected Home Assistant check automations and scripts */
  validateWithHomeAssistant: boolean;
  /** Use static mock HA registries for local Extension Host testing. */
  devMockConnection: boolean;
  updateConfiguration(config: DidChangeConfigurationParams): void;
}

export interface HomeAssistantConfiguration {
  longLivedAccessToken?: string;
  hostUrl?: string;
  ignoreCertificates: boolean;
  disableAutomaticFileAssociation: boolean;
  autoRenderTemplates: boolean;
  useSystemCertificates?: boolean;
  validateWithHomeAssistant?: boolean;
  devMockConnection?: boolean;
}

export class ConfigurationService implements IConfigurationService {
  public isConfigured = false;

  public token?: string;

  public url?: string;

  public ignoreCertificates = false;

  public disableAutomaticFileAssociation = false;

  public autoRenderTemplates = true;

  public useSystemCertificates = true;

  public validateWithHomeAssistant = true;

  public devMockConnection = false;

  /** Whether a configuration update from the client has supplied the URL and token */
  private credentialsFromClient = false;

  constructor() {
    this.setConfigViaEnvironmentVariables();

    this.refreshConfigured();
  }

  public updateConfiguration = (config: DidChangeConfigurationParams): void => {
    console.log("Received updated configuration from VS Code");
    
    // Store previous values to detect changes
    const prevToken = this.token;
    const prevUrl = this.url;
    const prevIgnoreCertificates = this.ignoreCertificates;
    const prevDisableAutomaticFileAssociation = this.disableAutomaticFileAssociation;
    const prevAutoRenderTemplates = this.autoRenderTemplates;
    const prevDevMockConnection = this.devMockConnection;

    // Get the Home Assistant configuration section
    const incoming = config.settings[
      "vscode-ha-config"
    ] as HomeAssistantConfiguration;
    
    // Update configuration values if we have a valid configuration object
    if (incoming && typeof incoming === "object") {
      console.log("Got valid configuration object");
      
      // The client always sends the token and URL as a pair, so either one replaces both. A
      // missing or empty value clears the old one: it's never reused with a different partner.
      if (incoming.longLivedAccessToken !== undefined || incoming.hostUrl !== undefined) {
        this.token = incoming.longLivedAccessToken || undefined;
        this.url = this.getUri(incoming.hostUrl ?? "");
        this.credentialsFromClient = true;
      }
      if (this.token) {
        console.log(`Token found in configuration (length: ${this.token.length})`);
      } else {
        console.log("No token in incoming configuration");
      }
      
      this.ignoreCertificates = !!incoming.ignoreCertificates;
      this.disableAutomaticFileAssociation = !!incoming.disableAutomaticFileAssociation;
      // Kept as they are when an update leaves them out: the auth middleware sends only the
      // credentials, which mustn't turn a setting the user switched off back on
      if (incoming.autoRenderTemplates !== undefined) {
        this.autoRenderTemplates = !!incoming.autoRenderTemplates;
      }
      if (incoming.useSystemCertificates !== undefined) {
        this.useSystemCertificates = !!incoming.useSystemCertificates;
      }
      if (incoming.validateWithHomeAssistant !== undefined) {
        this.validateWithHomeAssistant = !!incoming.validateWithHomeAssistant;
      }
      if (incoming.devMockConnection !== undefined) {
        this.devMockConnection = !!incoming.devMockConnection;
      }
    } else {
      console.warn("Received invalid or empty configuration object");
    }

    this.setConfigViaEnvironmentVariables();

    this.refreshConfigured();
    
    // Log changes for debugging
    if (this.token !== prevToken) {
      if (!prevToken && this.token) {
        console.log("Token was added to configuration");
      } else if (prevToken && !this.token) {
        console.log("Token was removed from configuration");
      } else {
        console.log("Token was updated in configuration");
      }
    }
    
    if (this.url !== prevUrl) {
      console.log(`URL was updated: '${prevUrl || "undefined"}' -> '${this.url || "undefined"}'`);
    }
    
    if (this.ignoreCertificates !== prevIgnoreCertificates) {
      console.log(`Ignore certificates setting changed: ${prevIgnoreCertificates} -> ${this.ignoreCertificates}`);
    }
    
    if (this.disableAutomaticFileAssociation !== prevDisableAutomaticFileAssociation) {
      console.log(`Disable automatic file association setting changed: ${prevDisableAutomaticFileAssociation} -> ${this.disableAutomaticFileAssociation}`);
    }
    
    if (this.autoRenderTemplates !== prevAutoRenderTemplates) {
      console.log(`Auto render templates setting changed: ${prevAutoRenderTemplates} -> ${this.autoRenderTemplates}`);
    }

    if (this.devMockConnection !== prevDevMockConnection) {
      console.log(`Dev mock connection setting changed: ${prevDevMockConnection} -> ${this.devMockConnection}`);
    }

    console.log(`Configuration status after update: ${this.isConfigured ? "Configured" : "Not Configured"}`);
  };

  private refreshConfigured(): void {
    this.isConfigured =
      this.devMockConnection || (`${this.url}` !== "" && !!this.token);
  }

  private setConfigViaEnvironmentVariables() {
    const envHassServer = process.env.HASS_SERVER;
    const envHassToken = process.env.HASS_TOKEN;
    const envSupervisorToken = process.env.SUPERVISOR_TOKEN;
    
    const envDevMock = process.env.HASS_DEV_MOCK;

    console.log("Checking environment variables for configuration:");
    console.log(`- HASS_SERVER: ${envHassServer ? "Present" : "Not present"}`);
    console.log(`- HASS_TOKEN: ${envHassToken ? "Present" : "Not present"}`);
    console.log(`- SUPERVISOR_TOKEN: ${envSupervisorToken ? "Present" : "Not present"}`);
    console.log(`- HASS_DEV_MOCK: ${envDevMock ? "Present" : "Not present"}`);

    if (envDevMock === "1" || envDevMock === "true") {
      this.devMockConnection = true;
      console.log("Dev mock connection enabled via HASS_DEV_MOCK env var");
    }

    // Once the client has sent a URL and token, they're the pair to use: the client already
    // considered the environment when choosing them. Filling in a missing half from here could
    // complete a workspace's incomplete pair with credentials it didn't supply.
    if (this.credentialsFromClient) {
      return;
    }

    // Set URL from environment if needed, but only for the environment's own token (or when
    // no token is set yet): a workspace token without a workspace URL stays incomplete
    if (!this.url && envHassServer && (!this.token || this.token === envHassToken)) {
      this.url = this.getUri(envHassServer);
      console.log(`Using URL from HASS_SERVER env var: ${this.url}`);
    }
    
    // Set token from environment if needed, but only for the environment's own URL (or when
    // no URL is set yet): never send it to a URL from somewhere else
    if (
      !this.token &&
      envHassToken &&
      (!this.url || (envHassServer !== undefined && this.url === this.getUri(envHassServer)))
    ) {
      this.token = envHassToken;
      console.log(`Using token from HASS_TOKEN env var (length: ${this.token.length})`);
    }
    
    // Handle Supervisor special case
    if (!this.url && !this.token && envSupervisorToken) {
      this.url = this.getUri("http://supervisor/core");
      this.token = envSupervisorToken;
      console.log(`Using Supervisor connection: URL=${this.url}, token length: ${this.token.length}`);
    }
  }

  private getUri = (value: string): string => {
    if (!value) {
      return "";
    }
    
    try {
      // Normalize the URL input
      let normalizedUrl = value.trim();
      
      // Ensure the URL has a protocol
      if (!normalizedUrl.includes("://")) {
        console.log(`URL '${normalizedUrl}' has no protocol, assuming http://`);
        normalizedUrl = `http://${normalizedUrl}`;
      }
      
      // Parse and validate the URL
      const url = new URL(normalizedUrl);
      
      // Now parse with vscodeUri to get the same format as the rest of the code
      const uri = vscodeUri.URI.parse(url.href);
      
      // Ensure path doesn't end with a slash unless it's just the root path
      const path = uri.path === "/" ? "" : uri.path.replace(/\/$/, "");
      
      // Return properly formatted URL
      const formattedUrl = `${uri.scheme}://${uri.authority}${path}`;
      console.log(`Formatted URL: '${value}' -> '${formattedUrl}'`);
      return formattedUrl;
    } catch (error) {
      console.error(`Failed to parse URL '${value}':`, error);
      return value; // Return original if parsing fails
    }
  };
}
