import {
  CompletionItem,
  CompletionItemKind,
  MarkupContent,
} from "vscode-languageserver-protocol";
import axios, { Method } from "axios";
import * as https from "https";
import {
  type Connection,
  type HassEntities,
  type HassServices,
  type AuthData,
  createConnection as haCreateConnection,
  Auth as HaAuth,
  subscribeEntities,
  subscribeServices,
} from "home-assistant-js-websocket";
import { IConfigurationService } from "../configuration";
import { createSocket } from "./socket";
import { SystemCertificateTrust } from "./systemCertificates";
import {
  DEV_MOCK_AREAS,
  DEV_MOCK_DEVICES,
  DEV_MOCK_ENTITIES,
  DEV_MOCK_FLOORS,
  DEV_MOCK_LABELS,
  DEV_MOCK_SERVICES,
  getDevMockDomainCompletions,
  getDevMockEntityCompletions,
  getDevMockHassDevices,
  getDevMockServiceCompletions,
} from "./devMockHaData";
import {
  DomainServices,
  findReloadActions,
  ReloadActionsResult,
  ServiceCallResult,
} from "./reloadActions";

export interface HassArea {
  area_id: string;
  floor_id: string | null;
  name: string;
  picture: string | null;
  icon: string | null;
  labels: string[];
  aliases: string[];
}

export interface HassAreas {
  [area_id: string]: HassArea;
}

export interface HassFloor {
  floor_id: string;
  name: string;
  level: number | null;
  icon: string | null;
  aliases: string[];
}

export interface HassFloors {
  [floor_id: string]: HassFloor;
}

export interface HassLabel {
  label_id: string;
  name: string;
  icon: string | null;
  color: string | null;
  description: string | null;
}

export interface HassDevice {
  area_id: string | null;
  configuration_url: string | null;
  config_entries: string[];
  connections: [string, string][];
  disabled_by: string | null;
  entry_type: string | null;
  hw_version: string | null;
  id: string;
  identifiers: [string, string][];
  manufacturer: string | null;
  model: string | null;
  name_by_user: string | null;
  name: string | null;
  sw_version: string | null;
  via_device_id: string | null;
  labels: string[];
}

export interface HassDevices {
  [device_id: string]: HassDevice;
}

export interface HassLabels {
  [label_id: string]: HassLabel;
}

export interface HassEntityRegistryEntry {
  area_id: string | null;
  config_entry_id: string | null;
  device_id: string | null;
  disabled_by: string | null;
  entity_category: string | null;
  entity_id: string;
  has_entity_name: boolean;
  hidden_by: string | null;
  icon: string | null;
  id: string;
  name: string | null;
  options: Record<string, any>;
  original_name: string | null;
  platform: string;
  translation_key: string | null;
  unique_id: string | null;
  labels: string[];
}

export interface HassEntityRegistry {
  [entity_id: string]: HassEntityRegistryEntry;
}

// Normal require(), and cast to the static type
// const ha =

// require("home-assistant-js-websocket/dist/haws.cjs") as typeof import("home-assistant-js-websocket");

/** One error of a block, as Home Assistant's validate_config command returns it */
export interface ValidateConfigError {
  message: string;
  /** Keys and list indexes inside the block */
  path: (string | number)[];
  /** What kind of error it is, such as extra_keys_not_allowed */
  code?: string | null;
}

/** The result for one block. Versions before errors were collected only give error. */
export interface ValidateConfigBlockResult {
  valid: boolean;
  error: string | null;
  errors?: ValidateConfigError[];
}

export type ValidateConfigRequest = Partial<Record<"triggers" | "conditions" | "actions", unknown>>;
export type ValidateConfigResult = Partial<
  Record<"triggers" | "conditions" | "actions", ValidateConfigBlockResult>
>;

export interface IHaConnection {
  tryConnect(): Promise<void>;
  notifyConfigUpdate(conf: any): Promise<void>;
  getAreaCompletions(): Promise<CompletionItem[]>;
  getDeviceCompletions(): Promise<CompletionItem[]>;
  getDomainCompletions(): Promise<CompletionItem[]>;
  getEntityCompletions(): Promise<CompletionItem[]>;
  getFloorCompletions(): Promise<CompletionItem[]>;
  getLabelCompletions(): Promise<CompletionItem[]>;
  getServiceCompletions(): Promise<CompletionItem[]>;
  getHassEntities(): Promise<HassEntities>;
  getHassDevices(): Promise<HassDevices>;
  getHassEntityRegistry(): Promise<HassEntityRegistry>;
  getHassServices(): Promise<HassServices>;
  resolveEntityCompletionDocumentation(entityId: string): Promise<MarkupContent | undefined>;
  validateConfig(request: ValidateConfigRequest): Promise<ValidateConfigResult | undefined>;
}

/**
 * Describes a failed REST request for the log. An AxiosError carries the request config,
 * whose Authorization header holds the token, so it's never logged whole.
 */
export function describeRequestError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const status = error.response
      ? ` (HTTP ${error.response.status}${error.response.statusText ? ` ${error.response.statusText}` : ""})`
      : "";
    const code = error.code ? ` [${error.code}]` : "";
    return `${error.message}${status}${code}`;
  }
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  return String(error);
}

/** What Home Assistant answered, to add to an error message: its message if it has one, cut short */
function describeResponseData(data: unknown): string {
  if (data === undefined || data === null || data === "") {
    return "";
  }
  const message = typeof data === "object" && "message" in data ? data.message : data;
  const text = typeof message === "string" ? message : JSON.stringify(message);
  return `: ${text.length > 300 ? `${text.slice(0, 300)}...` : text}`;
}

/** A failed request in one line, to show to the user */
function describeFailure(error: unknown): string {
  if (axios.isAxiosError(error)) {
    return `${describeRequestError(error)}${describeResponseData(error.response?.data)}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether the connection ended before Home Assistant answered, as it does when it stops for a
 * restart. A proxy, such as the Supervisor's for add-ons, answers 502 or 504 then.
 */
function isConnectionLost(error: unknown): boolean {
  return (
    axios.isAxiosError(error) &&
    (error.response ? [502, 504].includes(error.response.status) : error.code === "ECONNRESET")
  );
}

export class HaConnection implements IHaConnection {
  private connection: Connection | undefined;

  private hassAreas!: Promise<HassAreas>;

  private hassDevices!: Promise<HassDevices>;

  private hassEntities!: Promise<HassEntities>;

  private hassEntityRegistry!: Promise<HassEntityRegistry>;

  private hassFloors!: Promise<HassFloors>;

  private hassLabels!: Promise<HassLabels>;

  private hassServices!: Promise<HassServices>;

  // Cache the current entities to avoid memory churn from subscription updates
  private currentEntitiesCache: HassEntities | undefined;
  private currentServicesCache: HassServices | undefined;

  // Track unsubscribe functions to prevent memory leaks
  private unsubscribeEntities: (() => void) | undefined;
  private unsubscribeServices: (() => void) | undefined;
  private entityRegistrySubscription: Promise<(() => Promise<void>) | undefined> | undefined;

  // Track the last successful configuration to avoid unnecessary reconnections
  private lastSuccessfulConfig: {
    token?: string;
    url?: string;
    ignoreCertificates?: boolean;
    useSystemCertificates?: boolean;
    devMockConnection?: boolean;
  } = {};

  // Event callbacks for connection status
  public onConnectionEstablished: ((info: { name?: string; version?: string }) => void) | undefined;
  public onConnectionFailed: ((error: string) => void) | undefined;

  // Track the last entity count to avoid logging duplicate messages
  private lastEntityCount: number | undefined;

  // Counts disconnects: an attempt to connect started before the latest one is superseded, and
  // closes the connection it makes instead of keeping it
  private connectGeneration = 0;
  // The attempt to connect under way, if any, for callers to wait for (see createConnection)
  private connecting: { generation: number; promise: Promise<void> } | undefined;

  // Configuration updates run one at a time (see notifyConfigUpdate): the one running, and the
  // one to run after it for the updates that came meanwhile
  private configUpdateRunning: Promise<void> | undefined;
  private configUpdateQueued: Promise<void> | undefined;
  // How long an attempt to connect may take (see openConnectionWithTimeLimit)
  private connectTimeoutMs = 15 * 1000;
  // How long Home Assistant may take to list its actions (see fetchServices)
  private servicesTimeoutMs = 15 * 1000;

  // The agent of the REST calls, made for the current certificate settings (see getHttpsAgent)
  private httpsAgent: https.Agent | undefined;

  constructor(
    private configurationService: IConfigurationService,
    private certificateTrust: Pick<SystemCertificateTrust, "apply"> = new SystemCertificateTrust(),
  ) {}

  /**
   * The CAs to trust, as the useSystemCertificates setting says: set before each connection,
   * so a change of the setting is in place when the connection reconnects for it
   */
  private applyCertificateSettings(): void {
    this.certificateTrust.apply(this.configurationService.useSystemCertificates);
  }

  /**
   * The agent for the REST calls. Its own, not the shared https.globalAgent: it checks
   * certificates as ignoreCertificates says, like the WebSocket, and it's replaced when the
   * connection reconnects, so a socket or TLS session kept alive from before a change of the
   * certificate settings isn't reused.
   */
  private getHttpsAgent(): https.Agent {
    if (!this.httpsAgent) {
      this.applyCertificateSettings();
      this.httpsAgent = new https.Agent({
        keepAlive: true,
        rejectUnauthorized: !this.configurationService.ignoreCertificates,
      });
    }
    return this.httpsAgent;
  }

  private resetHttpsAgent(): void {
    this.httpsAgent?.destroy();
    this.httpsAgent = undefined;
  }

  public tryConnect = async (): Promise<void> => {
    try {
      if (this.configurationService.devMockConnection) {
        console.log("Dev mock connection mode enabled - using static test registries");
        this.lastSuccessfulConfig = {
          token: this.configurationService.token,
          url: this.configurationService.url,
          ignoreCertificates: this.configurationService.ignoreCertificates,
          useSystemCertificates: this.configurationService.useSystemCertificates,
          devMockConnection: true,
        };
        if (this.onConnectionEstablished) {
          this.onConnectionEstablished({
            name: "Dev Mock HA",
            version: "dev-mock",
          });
        }
        return;
      }
      await this.createConnection();
    } catch (error) {
      console.error("Failed to create initial connection:", error);
      // Don't rethrow - we want to allow partial functionality even if connection fails
    }
  };

  private async createConnection(): Promise<void> {
    // Enhanced connection debugging
    console.log("Creating Home Assistant connection...");
    console.log(`Configuration status: ${this.configurationService.isConfigured ? "Configured" : "Not Configured"}`);
    console.log(`URL configured: ${this.configurationService.url ? "Yes" : "No"}`);
    console.log(`Token available: ${this.configurationService.token ? "Yes" : "No"}`);
    console.log(`Dev mock connection: ${this.configurationService.devMockConnection ? "Yes" : "No"}`);

    if (this.configurationService.devMockConnection) {
      await this.tryConnect();
      return;
    }
    
    if (!this.configurationService.isConfigured) {
      console.log("Home Assistant is not configured, aborting connection attempt");
      return;
    }

    if (this.connection !== undefined) {
      console.log("Connection already exists, reusing existing connection");
      return;
    }

    // One attempt at a time: callers that come while one is under way wait for it, unless
    // it's for settings that have changed since (see connectGeneration)
    if (this.connecting?.generation === this.connectGeneration) {
      console.log("A connection to Home Assistant is already being made, waiting for it");
      return this.connecting.promise;
    }
    const generation = this.connectGeneration;
    const promise = this.connect(generation).finally(() => {
      if (this.connecting?.promise === promise) {
        this.connecting = undefined;
      }
    });
    this.connecting = { generation, promise };
    return promise;
  }

  /**
   * Opens the WebSocket, closing it if signal aborts before it's authenticated. Its own method
   * so tests can stand in for Home Assistant.
   */
  private openConnection(auth: HaAuth, signal: AbortSignal): Promise<Connection> {
    return haCreateConnection({
      auth,
      createSocket: async () =>
        createSocket(auth, this.configurationService.ignoreCertificates, signal),
    });
  }

  /**
   * Opens the connection, giving up after connectTimeoutMs. A server that accepts the
   * WebSocket but never finishes authenticating would otherwise keep the attempt, and the
   * configuration updates queued behind it (see notifyConfigUpdate), waiting for ever. On
   * giving up, the socket is closed, and a connection that still comes later is closed too.
   */
  private openConnectionWithTimeLimit(auth: HaAuth): Promise<Connection> {
    const abort = new AbortController();
    const opening = this.openConnection(auth, abort.signal);
    let timer: NodeJS.Timeout | undefined;
    const timeLimit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        // Not used, so not kept open, if it connects after all
        opening.then(
          (late): void => late.close(),
          (): void => undefined,
        );
        reject(
          new Error(
            `Home Assistant didn't finish connecting within ${this.connectTimeoutMs / 1000} seconds`,
          ),
        );
      }, this.connectTimeoutMs);
    });
    return Promise.race([opening, timeLimit]).finally(() => clearTimeout(timer));
  }

  /**
   * Connects for a caller that needs the connection, such as a registry lookup, and says if
   * there is one. When the attempt it waited for was superseded by a change of the settings,
   * it waits for the attempt that replaced it, so the caller doesn't keep the outcome of the
   * superseded one: a cached lookup would otherwise fail until the next change.
   */
  private async connectForCaller(): Promise<boolean> {
    for (;;) {
      const generation = this.connectGeneration;
      await this.createConnection();
      if (this.connection !== undefined || generation === this.connectGeneration) {
        return this.connection !== undefined;
      }
    }
  }

  private async connect(generation: number): Promise<void> {
    // The settings this attempt uses, stored as the last that worked if it succeeds: read now,
    // as they may change while it connects
    const attemptConfig = {
      token: this.configurationService.token,
      url: this.configurationService.url,
      ignoreCertificates: this.configurationService.ignoreCertificates,
      useSystemCertificates: this.configurationService.useSystemCertificates,
      // Stored too, or it always differs from the setting and every change reconnects
      devMockConnection: this.configurationService.devMockConnection,
    };

    this.applyCertificateSettings();

    // Log connection details before creating auth
    console.log(`Creating Home Assistant connection to URL: ${this.configurationService.url}`);
    
    if (!this.configurationService.url) {
      console.error("No URL configured for Home Assistant - connection will fail");
    }
    
    if (!this.configurationService.token) {
      console.error("No token configured for Home Assistant - authentication will fail");
      console.error("Debug: ConfigurationService state:", {
        isConfigured: this.configurationService.isConfigured,
        hasURL: !!this.configurationService.url,
        hasToken: !!this.configurationService.token,
        ignoreCerts: this.configurationService.ignoreCertificates
      });
    } else {
      console.log(`Using token with length: ${this.configurationService.token.length}, first chars: ${this.configurationService.token.substring(0, 5)}...`);
    }
    
    // Create proper WebSocket URL from HTTP URL
    const hassUrl = this.configurationService.url || "";
    let wsUrl = "";
    
    if (hassUrl) {
      try {
        // Remove trailing slashes to prevent double slashes in the path
        const normalizedUrl = hassUrl.replace(/\/+$/, "");
        const url = new URL(`${normalizedUrl}/api/websocket`);
        const wsProtocol = url.protocol === "https:" ? "wss:" : "ws:";
        wsUrl = `${wsProtocol}//${url.host}${url.pathname}`;
        console.log(`Generated WebSocket URL: ${wsUrl}`);
      } catch (error) {
        console.error(`Failed to generate WebSocket URL from ${hassUrl}:`, error);
      }
    }
    
    // Log token status before connection
    console.log(`Creating Home Assistant connection to URL: ${hassUrl}`);
    const hasToken = !!this.configurationService.token;
    console.log(`Token available for connection: ${hasToken ? "Yes" : "No"}`);
    if (hasToken) {
      console.log(`Token appears valid (length: ${this.configurationService.token!.length})`);
    } else {
      console.error("No token available! Authentication will fail.");
    }
    
    // Create auth object with both HTTP and WebSocket URLs
    const auth = new HaAuth({
      access_token: this.configurationService.token || "",
      expires: +new Date(new Date().getTime() + 1e11),
      wsUrl: wsUrl,
      clientId: "",
      expires_in: +new Date(new Date().getTime() + 1e11),
      refresh_token: "",
      // Custom property for HTTP URL that may be used in custom components
      hassUrl: hassUrl,
    } as AuthData);

    let connection: Connection;
    try {
      // Validate required connection params before attempting connection
      if (!auth.wsUrl) {
        console.error("Missing WebSocket URL - unable to connect to Home Assistant");
        this.handleConnectionError("ERR_MISSING_WS_URL");
        throw new Error("Missing WebSocket URL for Home Assistant connection");
      }
      
      if (!auth.accessToken) {
        console.error("Missing access token - Home Assistant authentication will fail");
        // Continue trying - the connection might work for non-secured endpoints
      }
      
      console.log("Connecting to Home Assistant...");
      console.log(`Using WebSocket URL: ${auth.wsUrl}`);
      
      connection = await this.openConnectionWithTimeLimit(auth);
      if (generation !== this.connectGeneration) {
        // Disconnected while it connected, for a change of the settings or to shut down: a
        // later attempt, if any, makes the connection to keep
        console.log("Closing a connection to Home Assistant that was superseded while it connected");
        connection.close();
        return;
      }
      this.connection = connection;
      console.log("Connected to Home Assistant");

      // Store successful connection configuration
      this.lastSuccessfulConfig = attemptConfig;
      console.log("Stored successful connection configuration for future reference");
      
      // Notify about successful connection
      if (this.onConnectionEstablished) {
        try {
          // Get instance name if possible
          let instanceName;
          let version;
          try {
            const configResponse = await this.callApi("get", "config");
            if (configResponse && typeof configResponse === "object") {
              instanceName = configResponse.location_name;
              version = configResponse.version;
            }
          } catch (error) {
            console.log("Could not fetch Home Assistant instance name:", error);
          }
          
          // Trigger connection established callback
          this.onConnectionEstablished({
            name: instanceName,
            version: version
          });
        } catch (cbError) {
          console.error("Error in connection established callback:", cbError);
        }
      }
    } catch (error) {
      if (generation !== this.connectGeneration) {
        // Not the current attempt: its failure is no news, and it mustn't clear a connection
        // a later attempt made
        console.log("A superseded attempt to connect to Home Assistant failed:", error);
        return;
      }
      console.error("Failed to connect to Home Assistant:", error);

      // Notify about connection failure
      if (this.onConnectionFailed) {
        let errorMessage = "Unknown error";
        if (typeof error === "string") {
          errorMessage = error;
        } else if (error && typeof error === "object" && "message" in error) {
          errorMessage = error.message as string;
        }
        try {
          this.onConnectionFailed(errorMessage);
        } catch (cbError) {
          console.error("Error in connection failed callback:", cbError);
        }
      }
      
      this.handleConnectionError(error);
      throw error;
    }

    connection.addEventListener("ready", () => {
      console.log("(re-)connected to Home Assistant");
      if (this.onConnectionEstablished) {
        this.onConnectionEstablished({ name: "Home Assistant", version: "1.0" });
      }
    });

    connection.addEventListener("disconnected", () => {
      console.warn("Lost connection with Home Assistant");
      // Registry changes made while disconnected send no event, and the subscription is
      // restored on reconnect without one, so fetch the registry again after reconnecting
      this.hassEntityRegistry = undefined as any;
    });

    connection.addEventListener("reconnect-error", (data) => {
      console.error("Reconnect error with Home Assistant", data);
      if (this.onConnectionFailed) {
        this.onConnectionFailed("Reconnect error");
      }
    });
  }

  private handleConnectionError = (error: any) => {
    this.connection = undefined;
    
    // Ensure we have some token to use for debugging
    let tokenIndication = "(no token)";
    if (this.configurationService.token) {
      tokenIndication = `${this.configurationService.token}`.substring(0, 5) + "...";
    }
    
    // Get a more descriptive error message
    let errorText = error;
    let detailedError = "";
    
    switch (error) {
      case 1:
        errorText = "ERR_CANNOT_CONNECT";
        detailedError = "Cannot connect to the server. Check your network connection and server URL.";
        break;
      case 2:
        errorText = "ERR_INVALID_AUTH";
        detailedError = "Authentication failed. Your token may be invalid or expired.";
        break;
      case 3:
        errorText = "ERR_CONNECTION_LOST";
        detailedError = "Connection was established but then lost. The server might be restarting.";
        break;
      case 4:
        errorText = "ERR_HASS_HOST_REQUIRED";
        detailedError = "No Home Assistant host URL configured. Please set a valid host URL.";
        break;
      case "ERR_MISSING_WS_URL":
        errorText = "ERR_MISSING_WS_URL";
        detailedError = "Failed to generate WebSocket URL. Check your Host URL configuration.";
        break;
      default:
        // If it's an object with a message property, use that
        if (error && typeof error === "object" && "message" in error) {
          detailedError = error.message;
        } else if (error && typeof error === "object" && "code" in error) {
          // Node.js networking errors
          errorText = `Network Error: ${error.code}`;
          if (error.code === "ENOTFOUND") {
            detailedError = "Host not found. Check your server URL and network connection.";
          } else if (error.code === "ECONNREFUSED") {
            detailedError = "Connection refused. Verify the server is running and accessible.";
          } else {
            detailedError = `Error connecting to server: ${error.code}`;
          }
        }
    }
    
    // Log detailed diagnostics
    console.error(`Error connecting to Home Assistant Server at ${this.configurationService.url || "(no URL)"}`);
    console.error(`Token: ${tokenIndication}`);
    console.error(`Error code: ${errorText}`);
    console.error(`Details: ${detailedError || "No additional details"}`);
    
    // Also log the full message for backwards compatibility
    const message = `Error connecting to your Home Assistant Server at ${this.configurationService.url || "(no URL)"} and token '${tokenIndication}', check your network or update your VS Code Settings, make sure to (also) check your workspace settings! Error: ${errorText} - ${detailedError}`;
    console.error(message);
  };

  /**
   * Reconnects if the settings changed, or if not connected. Updates run one at a time, and
   * those that come while one runs share one run after it, which reads the settings as they
   * are then: the last settings win, with one connection.
   */
  public notifyConfigUpdate = (): Promise<void> => {
    if (!this.configUpdateRunning) {
      return this.startConfigUpdate();
    }
    if (!this.configUpdateQueued) {
      console.log("Configuration update detected while another is applied, applying it after");
      const next = (): Promise<void> => {
        this.configUpdateQueued = undefined;
        return this.startConfigUpdate();
      };
      this.configUpdateQueued = this.configUpdateRunning.then(next, next);
    }
    return this.configUpdateQueued;
  };

  private startConfigUpdate(): Promise<void> {
    const run = this.applyConfigUpdate().finally(() => {
      if (this.configUpdateRunning === run) {
        this.configUpdateRunning = undefined;
      }
    });
    this.configUpdateRunning = run;
    return run;
  }

  private applyConfigUpdate = async (): Promise<void> => {
    console.log("Configuration update detected, checking if reconnection is needed...");

    if (this.configurationService.devMockConnection) {
      console.log("Dev mock connection mode active after config update");
      await this.tryConnect();
      return;
    }
    
    // Check if the token or URL has changed since last successful connection
    const tokenChanged = this.lastSuccessfulConfig.token !== this.configurationService.token;
    const urlChanged = this.lastSuccessfulConfig.url !== this.configurationService.url;
    const certSettingChanged =
      this.lastSuccessfulConfig.ignoreCertificates !== this.configurationService.ignoreCertificates ||
      this.lastSuccessfulConfig.useSystemCertificates !==
        this.configurationService.useSystemCertificates;
    const mockSettingChanged =
      this.lastSuccessfulConfig.devMockConnection !==
      this.configurationService.devMockConnection;
    
    const changed = tokenChanged || urlChanged || certSettingChanged || mockSettingChanged;
    // Without a connection, any change is a reason to try again: the last attempt may have
    // failed, and lastSuccessfulConfig is only what last worked, so a setting put back to that
    // value wouldn't count as a change
    const connected = this.connection !== undefined;
    if (!changed && connected) {
      console.log("No relevant configuration changes detected, skipping reconnection");
      return;
    }

    if (changed) {
      console.log("Configuration changes detected, reconnecting to Home Assistant...");
    } else {
      console.log("Not connected to Home Assistant, trying to connect again...");
    }
    if (tokenChanged) {
      console.log("Token has changed, reconnection required");
    }
    if (urlChanged) {
      console.log("Server URL has changed, reconnection required");
    }
    if (certSettingChanged) {
      console.log("Certificate settings changed, reconnection required");
    }
    
    this.disconnect();
    // REST calls start over too, with the certificate settings as they are now
    this.resetHttpsAgent();

    // Reset connection state to force full reconnection
    this.connection = undefined;
    this.hassAreas = undefined as any;
    this.hassDevices = undefined as any;
    this.hassEntities = undefined as any;
    this.hassEntityRegistry = undefined as any;
    this.hassFloors = undefined as any;
    this.hassLabels = undefined as any;
    this.hassServices = undefined as any;

    // Clear caches to release memory
    this.currentEntitiesCache = undefined;
    this.currentServicesCache = undefined;

    // tryConnect doesn't throw: a failure is logged, and reported with onConnectionFailed, by
    // createConnection. On success, createConnection also stores lastSuccessfulConfig and calls
    // onConnectionEstablished, so only the outcome is logged here.
    await this.tryConnect();
    if (this.connection !== undefined) {
      console.log("Successfully reconnected to Home Assistant after configuration update");
    } else if (!this.configurationService.isConfigured) {
      console.log("Not reconnecting to Home Assistant: the URL or token is missing");
    } else {
      console.log("Could not reconnect to Home Assistant after configuration update");
    }
  };

  private getHassAreas = async (): Promise<HassAreas> => {
    if (this.hassAreas !== undefined) {
      return this.hassAreas;
    }

    await this.connectForCaller();

    this.hassAreas = new Promise<HassAreas>(
      // eslint-disable-next-line no-async-promise-executor
      async (resolve, reject) => {
        if (!this.connection) {
          return reject();
        }
        this.connection
          ?.sendMessagePromise<HassArea[]>({
            type: "config/area_registry/list",
          })
          .then((areas) => {
            console.log(`Got ${areas.length} areas from Home Assistant`);
            const repacked_areas: HassAreas = {};
            areas.forEach((area) => {
              repacked_areas[area.area_id] = area;
            });
            return resolve(repacked_areas);
          });
      },
    );
    return this.hassAreas;
  };

  public async getAreaCompletions(): Promise<CompletionItem[]> {
    if (this.configurationService.devMockConnection) {
      return DEV_MOCK_AREAS;
    }

    const areas = await this.getHassAreas();

    if (!areas) {
      return [];
    }

    const completions: CompletionItem[] = [];

    for (const [, value] of Object.entries(areas)) {
      const completionItem = CompletionItem.create(`${value.area_id}`);
      completionItem.detail = value.name;
      completionItem.kind = CompletionItemKind.Variable;
      completionItem.filterText = `${value.area_id} ${value.name}`;
      completionItem.insertText = value.area_id;
      completionItem.data = {};
      completionItem.data.isArea = true;

      completionItem.documentation = {
        kind: "markdown",
        value: `**${value.area_id}** \r\n \r\n`,
      } as MarkupContent;

      let floor = value.floor_id;
      if (!floor) {
        floor = "No floor assigned";
      }
      completionItem.documentation.value += `Floor: ${floor} \r\n \r\n`;

      completions.push(completionItem);
    }
    return completions;
  }

  private getHassFloors = async (): Promise<HassFloors> => {
    if (this.hassFloors !== undefined) {
      return this.hassFloors;
    }

    await this.connectForCaller();

    this.hassFloors = new Promise<HassFloors>(
      // eslint-disable-next-line no-async-promise-executor
      async (resolve, reject) => {
        if (!this.connection) {
          return reject();
        }
        this.connection
          ?.sendMessagePromise<HassFloor[]>({
            type: "config/floor_registry/list",
          })
          .then((floors) => {
            console.log(`Got ${floors.length} floors from Home Assistant`);
            const repacked_floors: HassFloors = {};
            floors.forEach((floor) => {
              repacked_floors[floor.floor_id] = floor;
            });
            return resolve(repacked_floors);
          });
      },
    );
    return this.hassFloors;
  };

  public async getFloorCompletions(): Promise<CompletionItem[]> {
    if (this.configurationService.devMockConnection) {
      return DEV_MOCK_FLOORS;
    }

    const floors = await this.getHassFloors();

    if (!floors) {
      return [];
    }

    const completions: CompletionItem[] = [];

    for (const [, value] of Object.entries(floors)) {
      const completionItem = CompletionItem.create(`${value.floor_id}`);
      completionItem.detail = value.name;
      completionItem.kind = CompletionItemKind.Variable;
      completionItem.filterText = `${value.floor_id} ${value.name}`;
      completionItem.insertText = value.floor_id;
      completionItem.data = {};
      completionItem.data.isFloor = true;

      completionItem.documentation = {
        kind: "markdown",
        value: `**${value.floor_id}** \r\n`,
      } as MarkupContent;
      completions.push(completionItem);
    }
    return completions;
  }

  private getHassDevicesInternal = async (): Promise<HassDevices> => {
    if (this.hassDevices !== undefined) {
      return this.hassDevices;
    }

    await this.connectForCaller();

    this.hassDevices = new Promise<HassDevices>(
      // eslint-disable-next-line no-async-promise-executor
      async (resolve, reject) => {
        if (!this.connection) {
          return reject();
        }
        this.connection
          ?.sendMessagePromise<HassDevice[]>({
            type: "config/device_registry/list",
          })
          .then((devices) => {
            console.log(`Got ${devices.length} devices from Home Assistant`);
            const repacked_devices: HassDevices = {};
            devices.forEach((device) => {
              repacked_devices[device.id] = device;
            });
            return resolve(repacked_devices);
          });
      },
    );
    return this.hassDevices;
  };

  public async getHassDevices(): Promise<HassDevices> {
    if (this.configurationService.devMockConnection) {
      return getDevMockHassDevices();
    }
    return this.getHassDevicesInternal();
  }

  public async getDeviceCompletions(): Promise<CompletionItem[]> {
    if (this.configurationService.devMockConnection) {
      return DEV_MOCK_DEVICES;
    }

    const devices = await this.getHassDevices();

    if (!devices) {
      return [];
    }

    const completions: CompletionItem[] = [];

    for (const [, value] of Object.entries(devices)) {
      const completionItem = CompletionItem.create(`${value.id}`);
      completionItem.detail = value.name || value.id;
      completionItem.kind = CompletionItemKind.Variable;
      completionItem.filterText = `${value.id} ${value.name || ""}`;
      completionItem.insertText = value.id;
      completionItem.data = {};
      completionItem.data.isDevice = true;

      completionItem.documentation = {
        kind: "markdown",
        value: `**${value.id}** \r\n \r\n`,
      } as MarkupContent;

      if (value.name) {
        completionItem.documentation.value += `Name: ${value.name} \r\n \r\n`;
      }

      if (value.manufacturer) {
        completionItem.documentation.value += `Manufacturer: ${value.manufacturer} \r\n \r\n`;
      }

      if (value.model) {
        completionItem.documentation.value += `Model: ${value.model} \r\n \r\n`;
      }

      let area = value.area_id;
      if (!area) {
        area = "No area assigned";
      }
      completionItem.documentation.value += `Area: ${area} \r\n \r\n`;

      completions.push(completionItem);
    }
    return completions;
  }

  public async getHassEntities(): Promise<HassEntities> {
    if (this.configurationService.devMockConnection) {
      return DEV_MOCK_ENTITIES;
    }

    // If we have a cached value, return it immediately
    // This is updated in real-time by the subscription callback
    if (this.currentEntitiesCache !== undefined) {
      return this.currentEntitiesCache;
    }

    // If we already have a promise waiting for initial load, return it
    if (this.hassEntities !== undefined) {
      return this.hassEntities;
    }

    await this.connectForCaller();

    this.hassEntities = new Promise<HassEntities>(
      // eslint-disable-next-line no-async-promise-executor
      async (resolve, reject) => {
        if (!this.connection) {
          return reject();
        }

        // Unsubscribe from previous subscription to prevent memory leak
        if (this.unsubscribeEntities) {
          this.unsubscribeEntities();
          this.unsubscribeEntities = undefined;
        }

        // Subscribe to entities and update cache on every change
        // This prevents memory churn from creating new promise values on each update
        this.unsubscribeEntities = subscribeEntities(this.connection, (entities) => {
          const entityCount = Object.keys(entities).length;

          // Only log if the entity count has changed
          if (this.lastEntityCount !== entityCount) {
            if (this.lastEntityCount === undefined) {
              // Initial load
              console.log(`Got ${entityCount} entities from Home Assistant`);
            } else {
              const diff = entityCount - this.lastEntityCount;
              if (diff > 0) {
                console.log(`Got ${diff} new entities from Home Assistant (total: ${entityCount})`);
              } else {
                console.log(`${Math.abs(diff)} entities have been removed from Home Assistant (total: ${entityCount})`);
              }
            }
            this.lastEntityCount = entityCount;
          }

          // Update the cache with the latest entities
          // This is more memory-efficient than creating new promises on each update
          this.currentEntitiesCache = entities;

          // Only resolve the promise once (on first load)
          resolve(entities);
        });
      },
    );
    return this.hassEntities;
  }

  private getHassEntityRegistryInternal = async (): Promise<HassEntityRegistry> => {
    // The cache is only kept current while the update subscription is active. If setting it
    // up failed, retry it and fetch the registry again instead of serving stale data.
    if (this.hassEntityRegistry !== undefined && this.entityRegistrySubscription) {
      return this.hassEntityRegistry;
    }

    await this.connectForCaller();
    const connection = this.connection;
    if (!connection) {
      throw new Error("Not connected to Home Assistant");
    }

    // Fetch the registry again after any change to it, such as an entity being disabled,
    // enabled or removed, so disabled_by values stay current
    if (!this.entityRegistrySubscription) {
      this.entityRegistrySubscription = connection
        .subscribeEvents(() => {
          this.hassEntityRegistry = undefined as any;
        }, "entity_registry_updated")
        .catch((error): undefined => {
          console.log("Could not subscribe to entity registry updates:", error);
          this.entityRegistrySubscription = undefined;
          return undefined;
        });
    }

    const registry = connection
      .sendMessagePromise<HassEntityRegistryEntry[]>({
        type: "config/entity_registry/list",
      })
      .then((entityEntries) => {
        console.log(`Got ${entityEntries.length} entity registry entries from Home Assistant`);
        const repacked_entities: HassEntityRegistry = {};
        entityEntries.forEach((entry) => {
          repacked_entities[entry.entity_id] = entry;
        });
        return repacked_entities;
      })
      .catch((error) => {
        // Let callers fall back, and try again on the next request
        if (this.hassEntityRegistry === registry) {
          this.hassEntityRegistry = undefined as any;
        }
        throw error;
      });
    this.hassEntityRegistry = registry;
    return registry;
  };

  public async getHassEntityRegistry(): Promise<HassEntityRegistry> {
    if (this.configurationService.devMockConnection) {
      return {};
    }
    return this.getHassEntityRegistryInternal();
  }

  private getHassLabels = async (): Promise<HassLabels> => {
    if (this.hassLabels !== undefined) {
      return this.hassLabels;
    }

    await this.connectForCaller();

    this.hassLabels = new Promise<HassLabels>(
      // eslint-disable-next-line no-async-promise-executor
      async (resolve, reject) => {
        if (!this.connection) {
          return reject();
        }
        this.connection
          ?.sendMessagePromise<HassLabel[]>({
            type: "config/label_registry/list",
          })
          .then((labels) => {
            console.log(`Got ${labels.length} labels from Home Assistant`);
            const repacked_labels: HassLabels = {};
            labels.forEach((label) => {
              repacked_labels[label.label_id] = label;
            });
            return resolve(repacked_labels);
          });
      },
    );
    return this.hassLabels;
  };

  public async getLabelCompletions(): Promise<CompletionItem[]> {
    if (this.configurationService.devMockConnection) {
      return DEV_MOCK_LABELS;
    }

    const labels = await this.getHassLabels();

    if (!labels) {
      return [];
    }

    const completions: CompletionItem[] = [];

    for (const [, value] of Object.entries(labels)) {
      const completionItem = CompletionItem.create(`${value.label_id}`);
      completionItem.detail = value.name;
      completionItem.kind = CompletionItemKind.Variable;
      completionItem.filterText = `${value.label_id} ${value.name}`;
      completionItem.insertText = value.label_id;
      completionItem.data = {};
      completionItem.data.isLabel = true;

      completionItem.documentation = {
        kind: "markdown",
        value: `**${value.label_id}** \r\n`,
      } as MarkupContent;
      completions.push(completionItem);
    }
    return completions;
  }

  private async getAreaName(areaId: string | undefined): Promise<string | null> {
    if (!areaId) {
      return null;
    }

    try {
      const areaCompletions = await this.getAreaCompletions();
      const area = areaCompletions.find(a => a.label === areaId);
      return area?.detail || areaId;
    } catch (error) {
      console.log("Error getting area name:", error);
      return areaId;
    }
  }

  private async getFloorName(areaId: string | undefined): Promise<string | null> {
    if (!areaId) {
      return null;
    }

    try {
      // First get the floor_id from the area
      const areaCompletions = await this.getAreaCompletions();
      const area = areaCompletions.find(a => a.label === areaId);
      
      if (!area?.documentation) {
        return null;
      }

      // Extract floor info from area documentation
      const docValue = typeof area.documentation === "string" 
        ? area.documentation 
        : area.documentation.value;
        
      const floorMatch = docValue.match(/Floor:\s*([^\r\n]+)/);
      if (!floorMatch || floorMatch[1].trim() === "No floor assigned") {
        return null;
      }

      const floorId = floorMatch[1].trim();
      
      // Get human-readable floor name
      const floorCompletions = await this.getFloorCompletions();
      const floor = floorCompletions.find(f => f.label === floorId);
      return floor?.detail || floorId;
    } catch (error) {
      console.log("Error getting floor name:", error);
      return null;
    }
  }

  private async getDeviceForEntity(entityId: string): Promise<{ area_id: string | null; id: string } | null> {
    if (!entityId) {
      return null;
    }

    try {
      // Get the entity registry entry to find device_id
      const entityRegistry = await this.getHassEntityRegistry();
      const entityEntry = entityRegistry[entityId];
      
      if (!entityEntry || !entityEntry.device_id) {
        return null;
      }

      // Get the device information
      const devices = await this.getHassDevices();
      const device = devices[entityEntry.device_id];
      
      if (!device) {
        return null;
      }

      return {
        area_id: device.area_id,
        id: device.id
      };
    } catch (error) {
      console.log("Error getting device for entity:", error);
      return null;
    }
  }

  public async getEntityCompletions(): Promise<CompletionItem[]> {
    if (this.configurationService.devMockConnection) {
      return getDevMockEntityCompletions();
    }

    const entities = await this.getHassEntities();

    if (!entities) {
      return [];
    }

    const completions: CompletionItem[] = [];

    for (const [, value] of Object.entries(entities)) {
      const completionItem = CompletionItem.create(`${value.entity_id}`);
      completionItem.detail = value.attributes.friendly_name;
      completionItem.kind = CompletionItemKind.Variable;
      completionItem.filterText = `${value.entity_id} ${value.attributes.friendly_name}`;
      completionItem.insertText = value.entity_id;
      completionItem.data = {
        isEntity: true,
        entityId: value.entity_id,
      };

      // Don't generate documentation upfront - this causes massive performance issues
      // with hundreds/thousands of entities. Documentation will be lazy-loaded on-demand
      // in onCompletionResolve when the user actually selects/focuses the completion item.

      completions.push(completionItem);
    }
    return completions;
  }

  private safeStringify(value: any, maxLength = 200): string {
    try {
      // Handle primitives
      if (value === null || value === undefined) {
        return String(value);
      }
      if (typeof value === "string") {
        return value.length > maxLength ? value.substring(0, maxLength) + "..." : value;
      }
      if (typeof value === "number" || typeof value === "boolean") {
        return String(value);
      }

      // Handle arrays
      if (Array.isArray(value)) {
        if (value.length === 0) {
          return "[]";
        }
        // Only show first few items to avoid very long strings
        const items = value.slice(0, 3).map(item => {
          if (typeof item === "object") {
            return "[object]";
          }
          return String(item);
        });
        const result = items.join(", ");
        const suffix = value.length > 3 ? ` ... (${value.length - 3} more)` : "";
        return result + suffix;
      }

      // Handle objects with circular reference protection
      if (typeof value === "object") {
        try {
          const seen = new WeakSet();
          const str = JSON.stringify(value, (_key, val) => {
            if (typeof val === "object" && val !== null) {
              if (seen.has(val)) {
                return "[Circular]";
              }
              seen.add(val);
            }
            return val;
          });
          return str.length > maxLength ? str.substring(0, maxLength) + "..." : str;
        } catch {
          return "[object]";
        }
      }

      return String(value);
    } catch {
      return "[error converting value]";
    }
  }

  private async createEntityCompletionMarkdown(entity: any): Promise<string> {
    // Show friendly name on top, fallback to entity_id if missing
    let markdown = "";

    // Get device and area information for contextual display
    const deviceInfo = await this.getDeviceForEntity(entity.entity_id);
    const areaName = deviceInfo ? await this.getAreaName(deviceInfo.area_id) : null;
    const floorName = deviceInfo ? await this.getFloorName(deviceInfo.area_id) : null;

    // Add contextual information (device, area, floor) right after entity name
    if (areaName || floorName) {
      if (areaName) {
        markdown += `📍 ${areaName}\n`;
      }
      if (floorName) {
        markdown += `🏠 ${floorName}\n`;
      }
      markdown += "\n";
    }

    // Current state
    if (entity.state !== undefined) {
      let stateDisplay = `**Current State:** \`${entity.state}\``;

      // Add unit of measurement if available
      if (entity.attributes?.unit_of_measurement) {
        stateDisplay += ` ${entity.attributes.unit_of_measurement}`;
      }
      markdown += stateDisplay + "\n\n";
    }

    // Last changed/updated information
    if (entity.last_changed) {
      try {
        const lastChanged = new Date(entity.last_changed);
        markdown += `**Last Changed:** ${lastChanged.toLocaleString()}\n\n`;
      } catch {
        // If date parsing fails, show raw value
        markdown += `**Last Changed:** ${entity.last_changed}\n\n`;
      }
    }

    // All attributes table (excluding useless ones)
    const attributeEntries: [string, string][] = [];

    // Add all attributes except filtered ones
    if (entity.attributes) {
      for (const [attr, value] of Object.entries(entity.attributes)) {
        // Filter out useless or redundant attributes
        if (attr === "supported_features" || attr === "friendly_name") {
          continue;
        }

        if (value !== undefined && value !== null) {
          const displayValue = this.safeStringify(value);
          attributeEntries.push([attr, displayValue]);
        }
      }
    }

    if (attributeEntries.length > 0) {
      // Sort attributes alphabetically
      attributeEntries.sort((a, b) => a[0].localeCompare(b[0]));

      markdown += "| Attribute | Value |\n";
      markdown += "|:----------|:------|\n";

      for (const [attr, displayValue] of attributeEntries) {
        markdown += `| ${attr} | ${displayValue} |\n`;
      }
      markdown += "\n";
    }

    return markdown;
  }

  public async resolveEntityCompletionDocumentation(entityId: string): Promise<MarkupContent | undefined> {
    try {
      const entities = await this.getHassEntities();
      if (!entities) {
        return undefined;
      }

      const entity = Object.values(entities).find((e: any) => e.entity_id === entityId);
      if (!entity) {
        return undefined;
      }

      return {
        kind: "markdown",
        value: await this.createEntityCompletionMarkdown(entity),
      } as MarkupContent;
    } catch (error) {
      console.error(`Error resolving entity completion documentation for ${entityId}:`, error);
      return undefined;
    }
  }

  public async getDomainCompletions(): Promise<CompletionItem[]> {
    if (this.configurationService.devMockConnection) {
      return getDevMockDomainCompletions();
    }

    const entities = await this.getHassEntities();
    let domains = [];

    if (!entities) {
      return [];
    }

    for (const [, value] of Object.entries(entities)) {
      domains.push(value.entity_id.split(".")[0]);
    }
    domains = [...new Set(domains)];

    const completions: CompletionItem[] = [];
    for (const domain of domains) {
      const completionItem = CompletionItem.create(domain);
      completionItem.kind = CompletionItemKind.Variable;
      completionItem.data = {};
      completionItem.data.isDomain = true;
      completions.push(completionItem);
    }
    return completions;
  }

  /**
   * Has Home Assistant check triggers, conditions and actions, the way it does when it loads
   * an automation or script. Undefined when there's no connection (or the dev mock one, which
   * has no validation). Rejects when Home Assistant refuses the request, for example a version
   * without the plural keys.
   */
  public async validateConfig(
    request: ValidateConfigRequest,
  ): Promise<ValidateConfigResult | undefined> {
    if (this.configurationService.devMockConnection) {
      return undefined;
    }
    await this.connectForCaller();
    if (!this.connection) {
      return undefined;
    }
    return this.connection.sendMessagePromise<ValidateConfigResult>({
      type: "validate_config",
      ...request,
    });
  }

  public async getHassServices(): Promise<HassServices> {
    if (this.configurationService.devMockConnection) {
      return DEV_MOCK_SERVICES;
    }

    // If we have a cached value, return it immediately
    // This is updated in real-time by the subscription callback
    if (this.currentServicesCache !== undefined) {
      return this.currentServicesCache;
    }

    // If we already have a promise waiting for initial load, return it
    if (this.hassServices !== undefined) {
      return this.hassServices;
    }

    await this.connectForCaller();

    this.hassServices = new Promise<HassServices>(
      // eslint-disable-next-line no-async-promise-executor
      async (resolve, reject) => {
        if (!this.connection) {
          return reject();
        }

        // Unsubscribe from previous subscription to prevent memory leak
        if (this.unsubscribeServices) {
          this.unsubscribeServices();
          this.unsubscribeServices = undefined;
        }

        // Subscribe to services and update cache on every change
        // This prevents memory churn from creating new promise values on each update
        this.unsubscribeServices = subscribeServices(this.connection, (services: HassServices) => {
          console.log(
            `Got ${Object.keys(services).length} services from Home Assistant`,
          );

          // Update the cache with the latest services
          // This is more memory-efficient than creating new promises on each update
          this.currentServicesCache = services;

          // Only resolve the promise once (on first load)
          return resolve(services);
        });
      },
    );
    return this.hassServices;
  };

  public async getServiceCompletions(): Promise<CompletionItem[]> {
    if (this.configurationService.devMockConnection) {
      return getDevMockServiceCompletions();
    }

    const services = await this.getHassServices();

    if (!services) {
      return [];
    }

    const completions: CompletionItem[] = [];

    for (const [domainKey, domainValue] of Object.entries(services)) {
      for (const [serviceKey, serviceValue] of Object.entries(domainValue)) {
        const completionItem = CompletionItem.create(
          `${domainKey}.${serviceKey}`,
        );
        completionItem.kind = CompletionItemKind.EnumMember;
        completionItem.filterText = `${domainKey}.${serviceKey}`;
        completionItem.insertText = completionItem.filterText;
        completionItem.data = {};
        completionItem.data.isService = true;

        const fields = Object.entries(serviceValue.fields);

        if (fields.length > 0) {
          completionItem.documentation = {
            kind: "markdown",
            value: `**${domainKey}.${serviceKey}:** \r\n \r\n`,
          } as MarkupContent;

          completionItem.documentation.value +=
            "| Field | Description | Example | \r\n";
          completionItem.documentation.value +=
            "| :---- | :---- | :---- | \r\n";

          for (const [fieldKey, fieldValue] of fields) {
            completionItem.documentation.value += `| ${fieldKey} | ${fieldValue.description} |  ${fieldValue.example} | \r\n`;
          }
        }
        completions.push(completionItem);
      }
    }

    return completions;
  }

  public disconnect(): void {
    // Supersedes an attempt to connect under way, connected or not: the connection it makes
    // would be for settings from before this
    this.connectGeneration++;
    if (!this.connection) {
      return;
    }
    console.log("Disconnecting from Home Assistant");

    // Unsubscribe from all subscriptions to prevent memory leaks
    if (this.unsubscribeEntities) {
      this.unsubscribeEntities();
      this.unsubscribeEntities = undefined;
    }
    if (this.unsubscribeServices) {
      this.unsubscribeServices();
      this.unsubscribeServices = undefined;
    }
    if (this.entityRegistrySubscription) {
      void this.entityRegistrySubscription
        .then((unsubscribe) => unsubscribe?.())
        .catch(() => {
          // The connection is closing anyway
        });
      this.entityRegistrySubscription = undefined;
    }
    // Without the subscription the registry can't be kept current
    this.hassEntityRegistry = undefined as any;

    // Clear caches to release memory immediately on disconnect
    this.currentEntitiesCache = undefined;
    this.currentServicesCache = undefined;

    this.connection.close();
    this.connection = undefined;

    // Notify about disconnection if handler exists
    if (this.onConnectionFailed) {
      try {
        this.onConnectionFailed("Disconnected");
      } catch (error) {
        console.error("Error in connection failed callback during disconnect:", error);
      }
    }
  }

  /**
   * Calls Home Assistant's REST API. A failed call returns what Home Assistant answered, or an
   * object with an error. It's also reported with console.error, which the language server shows
   * as a notification. A caller that shows the error itself passes throwOnError: it gets the
   * request's error instead, and nothing is reported. The request is aborted after timeoutMs,
   * if given.
   */
  public callApi = async (
    method: Method,
    api: string,
    requestBody?: any,
    { throwOnError = false, timeoutMs }: { throwOnError?: boolean; timeoutMs?: number } = {},
  ): Promise<any> => {
    if (this.configurationService.devMockConnection) {
      console.log(`Dev mock callApi ${method.toUpperCase()} ${api}`);
      if (api === "config" || api === "config/core/check_config") {
        return {
          location_name: "Dev Mock HA",
          version: "dev-mock",
          result: "valid",
        };
      }
      if (api === "template") {
        return `(dev-mock template) ${requestBody?.template ?? ""}`;
      }
      if (api === "error_log") {
        return "Dev mock mode: no error log available.\n";
      }
      return { result: "ok", mock: true };
    }

    try {
      const resp = await axios.request({
        method,
        url: `${this.configurationService.url}/api/${api}`,
        httpsAgent: this.getHttpsAgent(),
        headers: {
          Authorization: `Bearer ${this.configurationService.token}`,
        },
        data: requestBody,
        timeout: timeoutMs,
      });

      return resp.data;
    } catch (error) {
      if (throwOnError) {
        throw error;
      }
      // One message: each one is a notification of its own, and shows only its first argument
      console.error(
        `Error calling API ${api}: ${describeRequestError(error)}${describeResponseData(error.response?.data)}`,
      );

      // Extract error information for better error messages
      if (error.response) {
        // The request was made and the server responded with a status code outside of 2xx range
        // Return the error data to allow the caller to handle it
        return error.response.data;
      } else if (error.request) {
        // The request was made but no response was received
        return { error: "No response received from Home Assistant" };
      } else {
        // Something happened in setting up the request
        if (typeof error === "object" && error !== null) {
          if (error.message) {
            return { error: error.message };
          }
          try {
            return { error: JSON.stringify(error) };
          } catch {
            return { error: "Unknown error occurred" };
          }
        }
        return { error: String(error) };
      }
    }
    return Promise.resolve("");
  };

  /** Home Assistant's actions by domain, as it has them now. Rejects when it can't be asked */
  private async fetchServices(): Promise<DomainServices[]> {
    if (this.configurationService.devMockConnection) {
      return Object.entries(DEV_MOCK_SERVICES).map(([domain, services]) => ({ domain, services }));
    }
    const domains = await this.callApi("get", "services", undefined, {
      throwOnError: true,
      timeoutMs: this.servicesTimeoutMs,
    });
    if (!Array.isArray(domains)) {
      throw new Error("Home Assistant didn't answer with a list of actions");
    }
    return domains;
  }

  /**
   * The actions that reload something in this Home Assistant. Asked for each time: which ones
   * it has depends on its version and on what's set up in YAML.
   */
  public async getReloadActions(): Promise<ReloadActionsResult> {
    if (!this.configurationService.isConfigured) {
      return { success: false, error: "The connection to Home Assistant isn't set up" };
    }
    try {
      return { success: true, actions: findReloadActions(await this.fetchServices()) };
    } catch (error) {
      console.log(`Getting the reload actions failed: ${describeRequestError(error)}`);
      return { success: false, error: describeFailure(error) };
    }
  }

  /** Calls a service, and says how it went. The caller shows a failure: here it's only logged */
  public callService = async (
    domain: string,
    service: string,

    serviceData: any,
  ): Promise<ServiceCallResult> => {
    if (this.configurationService.devMockConnection) {
      console.log(
        `Dev mock callService ${domain}.${service}`,
        serviceData ?? {},
      );
      return { success: true };
    }
    if (!this.configurationService.isConfigured) {
      return {
        success: false,
        error: "The connection to Home Assistant isn't set up",
        connectionLost: false,
      };
    }

    try {
      const resp = await axios.request({
        method: "POST",
        url: `${this.configurationService.url}/api/services/${domain}/${service}`,
        httpsAgent: this.getHttpsAgent(),
        headers: {
          Authorization: `Bearer ${this.configurationService.token}`,
        },
        data: serviceData,
      });

      console.log(
        `Service Call ${domain}.${service} made succesfully, response:`,
      );
      console.log(JSON.stringify(resp.data, null, 1));
      return { success: true };
    } catch (error) {
      console.log(`Service call ${domain}.${service} failed: ${describeRequestError(error)}`);
      return {
        success: false,
        error: (await this.isMissingService(error, domain, service))
          ? "Home Assistant doesn't have this action. Its integration may not be set up in YAML"
          : describeFailure(error),
        connectionLost: isConnectionLost(error),
      };
    }
  };

  // Home Assistant answers 400 both for an action it doesn't have and for a call it refuses
  private async isMissingService(error: unknown, domain: string, service: string): Promise<boolean> {
    if (!axios.isAxiosError(error) || error.response?.status !== 400) {
      return false;
    }
    try {
      const domains = await this.fetchServices();
      return !domains.some((entry) => entry.domain === domain && service in entry.services);
    } catch {
      return false;
    }
  }
}
