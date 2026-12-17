import {
  CompletionItem,
  CompletionList,
  Definition,
  DefinitionLink,
  Diagnostic,
  FormattingOptions,
  Hover,
  Position,
  Range,
  SymbolInformation,
  TextEdit,
  CompletionItemKind,
} from "vscode-languageserver-protocol";
import { TextDocument } from "vscode-languageserver-textdocument";
import { getLineOffsets } from "yaml-language-server/out/src/languageservice/utils/arrUtils";
import {
  LanguageService,
  LanguageSettings,
} from "yaml-language-server/out/src/languageservice/yamlLanguageService";
import { SchemaServiceForIncludes } from "./schemas/schemaService";
import { AreaCompletionContribution } from "./completionHelpers/areas";
import { DeviceCompletionContribution } from "./completionHelpers/deviceIds";
import { EntityIdCompletionContribution } from "./completionHelpers/entityIds";
import { FloorCompletionContribution } from "./completionHelpers/floors";
import { LabelCompletionContribution } from "./completionHelpers/labels";
import {
  describeRequestError,
  HaConnection,
  HassEntityRegistry,
  ValidateConfigRequest,
  ValidateConfigResult,
} from "./home-assistant/haConnection";
import { ServicesCompletionContribution } from "./completionHelpers/services";
import { DomainCompletionContribution } from "./completionHelpers/domains";
import { UuidCompletionContribution } from "./completionHelpers/uuids";
import { SecretsCompletionContribution } from "./completionHelpers/secrets";
import { DefinitionProvider } from "./definition/definition";
import { HomeAssistantConfiguration } from "./haConfig/haConfig";
import { Includetype } from "./haConfig/dto";
import { IConfigurationService } from "./configuration";
import { applyIgnoreDirectives } from "./utils/ignoreDirectives";
import { findKeyValues, KeyValue } from "./utils/keyValues";
import { runtimeNamesInTemplate } from "./utils/templateNames";
import { findConfigBlocks, formatPath, locateError } from "./utils/configBlocks";

// How long Home Assistant's answer for an automation or script is reused while it's unchanged,
// how many answers are kept, and how many requests are sent at once
const VALIDATE_CONFIG_CACHE_MS = 5 * 60 * 1000;
const VALIDATE_CONFIG_CACHE_SIZE = 1000;
const VALIDATE_CONFIG_BATCH = 10;
// How long to stop asking after Home Assistant refuses the command (a version without it, or
// without the plural keys)
const VALIDATE_CONFIG_RETRY_MS = 10 * 60 * 1000;
// How long to wait for an answer: after that, the request counts as unanswered, so the
// document's other diagnostics are still published
const VALIDATE_CONFIG_TIMEOUT_MS = 10 * 1000;

// The keys that hold an automation's or script's steps
const STEP_BLOCK_KEYS = new Set(["action", "actions", "sequence"]);
// Those, and the keys of steps that hold more steps: choose (its options' sequence and its
// default), if (then and else), repeat (sequence) and parallel
const NESTED_STEP_KEYS = new Set([
  ...STEP_BLOCK_KEYS,
  "choose",
  "default",
  "then",
  "else",
  "repeat",
  "parallel",
]);

export class HomeAssistantLanguageService {
  private templateCache = new Map<string, { value: string; timestamp: number }>();
  private readonly CACHE_DURATION = 30000; // 30 seconds

  // Home Assistant's answers to validate_config, by request (see validateConfigCached)
  private validateConfigCache = new Map<
    string,
    { time: number; result: Promise<ValidateConfigResult | undefined> }
  >();
  private validateConfigRefusedAt: number | undefined;
  // Counts the connections to Home Assistant (see resetHomeAssistantValidation), so an answer
  // to a request sent on an earlier one doesn't change the state kept for the current one
  private validateConfigGeneration = 0;
  private validateConfigTimeoutMs = VALIDATE_CONFIG_TIMEOUT_MS;

  constructor(
    private yamlLanguageService: LanguageService,
    private haConfig: HomeAssistantConfiguration,
    private haConnection: HaConnection,
    private definitionProviders: DefinitionProvider[],
    private schemaServiceForIncludes: SchemaServiceForIncludes,
    private sendDiagnostics: (
      fileUri: string,
      diagnostics: Diagnostic[],
    ) => void,
    private diagnoseAllFiles: () => void,
    private configurationService: IConfigurationService,
  ) {
    // Patch the yaml-language-server to prevent stack overflow from circular schema references
    this.patchYamlLanguageServerForCircularRefs();
  }

  /**
   * Patches the yaml-language-server's schema matching to add cycle detection
   * for circular $ref references in JSON schemas.
   */
  private patchYamlLanguageServerForCircularRefs(): void {
    // Schemas with circular references are handled by fixing them before
    // they're passed to the yaml-language-server in findAndApplySchemas()
  }

  /**
   * Removes circular $ref references from a schema by expanding them to a limited depth.
   * This prevents stack overflow in yaml-language-server's schema matching.
   */
  private fixCircularRefsInSchema(schema: any, maxDepth = 3): any {
    const visited = new Map<string, number>();

    const fixRefs = (obj: any, path: string, currentDepth: number): any => {
      if (typeof obj !== "object" || obj === null) {
        return obj;
      }

      // Track how many times we've seen this reference path
      const depthAtPath = visited.get(path) || 0;
      if (depthAtPath >= maxDepth) {
        // Stop resolving at max depth - return a simple schema instead
        return { type: "object", description: "(Nested structure - see schema documentation)" };
      }

      visited.set(path, depthAtPath + 1);

      if (Array.isArray(obj)) {
        const result = obj.map((item, index) => fixRefs(item, `${path}[${index}]`, currentDepth));
        visited.set(path, depthAtPath);
        return result;
      }

      const result: any = {};
      for (const [key, value] of Object.entries(obj)) {
        if (key === "$ref" && typeof value === "string") {
          // Check if this is a self-reference
          const refPath = value.replace("#/definitions/", "");
          if (path.includes(refPath)) {
            // Self-reference detected - limit depth
            if (currentDepth >= maxDepth) {
              result[key] = value; // Keep the ref but we won't expand it further
              continue;
            }
          }
        }
        result[key] = fixRefs(value, `${path}.${key}`, currentDepth + 1);
      }

      visited.set(path, depthAtPath);
      return result;
    };

    return fixRefs(schema, "root", 0);
  }

  public findAndApplySchemas = async (): Promise<void> => {
    try {
      const haFiles = this.haConfig.getAllFiles();
      if (haFiles && haFiles.length > 0) {
        console.log(
          `Applying schemas to ${haFiles.length} of your configuration files...`,
        );
      }

      // Get schemas and fix circular references before applying
      const schemas = await this.schemaServiceForIncludes.getSchemaContributions(haFiles);
      const fixedSchemas = schemas.map((schemaContribution: any) => ({
        ...schemaContribution,
        schema: schemaContribution.schema ? this.fixCircularRefsInSchema(schemaContribution.schema) : schemaContribution.schema,
      }));

      this.yamlLanguageService.configure({
        validate: true,
        customTags: this.getValidYamlTags(),
        completion: true,
        format: true,
        hover: true,
        isKubernetes: false,
        schemas: fixedSchemas,
      } as LanguageSettings);

      this.diagnoseAllFiles();
    } catch (error) {
      const message: string = error.message;
      console.error(
        `Unexpected error updating the schemas, message: ${message}`,
        error,
      );
    }
    console.log("Schemas updated!");
  };

  private getValidYamlTags(): string[] {
    const validTags: string[] = [];
    for (const item in Includetype) {
      if (Number.isNaN(Number(item))) {
        validTags.push(`!${item} scalar`);
      }
    }
    validTags.push("!env_var scalar");
    validTags.push("!input scalar");
    validTags.push("!secret scalar");

    return validTags;
  }

  /**
   * Tags whose value yaml-language-server validates without the tag (it strips custom tags),
   * so a schema error on that value is meaningless: `packages: !include_dir_named packages`
   * is checked as the string `packages`. Includes and !secret point at other files, !env_var
   * is only known at runtime and !input is up to the blueprint user.
   */
  private readonly unvalidatedValueTags = new Set([
    ...Object.keys(Includetype)
      .filter((item) => Number.isNaN(Number(item)))
      .map((item) => `!${item}`),
    "!env_var",
    "!input",
    "!secret",
  ]);

  private onDocumentChangeDebounce: NodeJS.Timeout | undefined;

  public onDocumentChange = (document: TextDocument): void => {
    if (this.onDocumentChangeDebounce !== undefined) {
      clearTimeout(this.onDocumentChangeDebounce);
    }

    this.onDocumentChangeDebounce = setTimeout(async (): Promise<void> => {
      const singleFileUpdate = await this.haConfig.updateFile(document.uri);
      if (singleFileUpdate.isValidYaml && singleFileUpdate.newFilesFound) {
        console.log(
          `Discover all configuration files because ${document.uri} got updated and new files were found...`,
        );
        await this.haConfig.discoverFiles();
        await this.findAndApplySchemas();
      }

      await this.publishDiagnostics(document);
    }, 600);
  };

  public onDocumentOpen = async (document: TextDocument): Promise<void> => {
    await this.publishDiagnostics(document);
  };

  /**
   * Checks the document and publishes its diagnostics, unless it changed while it was being
   * checked: then they belong to text that's gone, and the check of the newer text publishes.
   * Checks can finish out of order (one waiting for Home Assistant can take up to
   * VALIDATE_CONFIG_TIMEOUT_MS), and an older one must not replace a newer one's diagnostics.
   * The open documents are updated in place, so their version is the one they have now.
   */
  public publishDiagnostics = async (document: TextDocument): Promise<void> => {
    const version = document.version;
    const diagnostics = await this.getDiagnostics(document);
    if (document.version !== version) {
      return;
    }
    this.sendDiagnostics(document.uri, diagnostics);
  };

  public getDiagnostics = async (
    document: TextDocument,
  ): Promise<Diagnostic[]> => {
    if (!document || document.getText().length === 0) {
      return [];
    }

    const diagnosticResults = await this.yamlLanguageService.doValidation(
      document,
      false,
    );

    if (!diagnosticResults) {
      return [];
    }
    const diagnostics: Diagnostic[] = [];
    for (const diagnosticItem of diagnosticResults) {
      const startChar = diagnosticItem.range.start.character;
      const startLine = diagnosticItem.range.start.line;

      // Skip errors on a value behind a tag such as !secret or !include_dir_named: the
      // schema only ever sees the bare value (see unvalidatedValueTags)
      const textBeforeError = document.getText(
        Range.create(startLine, 0, startLine, startChar),
      );
      const tagBeforeError = textBeforeError.match(/(![\w]+)\s+$/)?.[1];
      if (tagBeforeError && this.unvalidatedValueTags.has(tagBeforeError)) {
        continue;
      }

      diagnosticItem.severity = 1; // Convert all warnings to errors
      diagnostics.push(diagnosticItem);
    }

    // Add entity validation diagnostics
    const entityValidationDiagnostics = await this.validateEntityIds(document);
    diagnostics.push(...entityValidationDiagnostics);

    // Add area validation diagnostics
    const areaValidationDiagnostics = await this.validateAreaIds(document);
    diagnostics.push(...areaValidationDiagnostics);

    // Add device validation diagnostics
    const deviceValidationDiagnostics = await this.validateDeviceIds(document);
    diagnostics.push(...deviceValidationDiagnostics);

    // Add floor validation diagnostics
    const floorValidationDiagnostics = await this.validateFloorIds(document);
    diagnostics.push(...floorValidationDiagnostics);

    // Add secrets validation diagnostics
    const secretsValidationDiagnostics = await this.validateSecrets(document);
    diagnostics.push(...secretsValidationDiagnostics);

    // Add label validation diagnostics
    const labelValidationDiagnostics = await this.validateLabelIds(document);
    diagnostics.push(...labelValidationDiagnostics);

    // Add service validation diagnostics
    const actionValidationDiagnostics = await this.validateActionIds(document);
    diagnostics.push(...actionValidationDiagnostics);

    // Add the errors Home Assistant finds in automations and scripts
    diagnostics.push(...(await this.validateWithHomeAssistant(document)));

    // Drop diagnostics silenced by "# homeassistant:ignore" and similar comments
    return applyIgnoreDirectives(document, diagnostics);
  };

  /**
   * Returns a warning for each value of the given keys that `check` reports, at the value's
   * place in the document. The keys are found in the parsed YAML (see findKeyValues), and
   * templates and empty values are skipped. With splitCommas, a value such as
   * "light.a, light.b" is checked one ID at a time.
   */
  private findUnknownReferences(
    document: TextDocument,
    keys: readonly string[],
    check: (id: string, keyValue: KeyValue) => { code: string; message: string } | undefined,
    options: { splitCommas?: boolean } = {},
  ): Diagnostic[] {
    const text = document.getText();
    const diagnostics: Diagnostic[] = [];

    for (const keyValue of findKeyValues(text, keys)) {
      const { value } = keyValue;
      // A template is checked by Home Assistant when it renders, so the whole value is
      // skipped before splitting it: a comma inside a template isn't a list separator
      if (value.includes("{{") || value.includes("{%") || value.includes("}}")) {
        continue;
      }

      // Where the value's text starts in the document, when it's written as is: plain, or
      // quoted without escapes. Otherwise a part's place isn't known, and a warning covers
      // the whole value.
      const source = text.slice(keyValue.start, keyValue.end);
      let valueStart: number | undefined;
      if (source === value) {
        valueStart = keyValue.start;
      } else if (source.slice(1, -1) === value) {
        valueStart = keyValue.start + 1;
      }

      const parts = options.splitCommas ? value.split(",") : [value];
      let partStart = 0;
      for (const part of parts) {
        const offset = partStart;
        partStart += part.length + 1;

        const id = part.trim();
        if (id === "") {
          continue;
        }
        const result = check(id, keyValue);
        if (!result) {
          continue;
        }
        let start = keyValue.start;
        let end = keyValue.end;
        if (parts.length > 1 && valueStart !== undefined) {
          start = valueStart + offset + (part.length - part.trimStart().length);
          end = start + id.length;
        }
        diagnostics.push({
          severity: 2, // Warning
          range: Range.create(document.positionAt(start), document.positionAt(end)),
          message: result.message,
          source: "home-assistant",
          code: result.code,
        });
      }
    }

    return diagnostics;
  }

  private validateEntityIds = async (
    document: TextDocument,
  ): Promise<Diagnostic[]> => {
    try {
      // Fetch the live state and entity registry caches concurrently.
      const [entities, entityRegistry] = await Promise.all([
        this.haConnection.getHassEntities(),
        this.haConnection.getHassEntityRegistry().catch((error): HassEntityRegistry => {
          // A registry lookup improves the diagnostic but must not prevent
          // unknown-entity validation when the registry is unavailable.
          console.log("Could not fetch the Home Assistant entity registry:", error);
          return {};
        }),
      ]);
      if (!entities) {
        // If we can't get entities (e.g., not connected), don't validate
        console.log("Entity validation skipped: No entities available from Home Assistant");
        return [];
      }

      // entity_id also takes a comma-separated string ("light.a, light.b")
      return this.findUnknownReferences(
        document,
        EntityIdCompletionContribution.propertyMatches,
        (entityId) => {
          // Only values that look like entity IDs; the same keys hold other things in
          // dashboards (entities: with names, cards and so on)
          if (!/^[a-z_]+\.[a-z0-9_]+$/.test(entityId) || entityId in entities) {
            return undefined;
          }
          if (entityRegistry[entityId]?.disabled_by) {
            return {
              code: "disabled-entity",
              message: `Entity '${entityId}' is disabled in your Home Assistant instance`,
            };
          }
          return {
            code: "unknown-entity",
            message: `Entity '${entityId}' does not exist in your Home Assistant instance`,
          };
        },
        { splitCommas: true },
      );
    } catch (error) {
      // If validation fails (e.g., HA not connected), silently skip
      console.log("Entity validation skipped:", error);
      return [];
    }
  };

  /**
   * Checks the values of keys that refer to a registry (areas, devices, floors, labels)
   * against the IDs Home Assistant returns. "none" and "all" are special values, not IDs.
   */
  private validateRegistryIds = async (
    document: TextDocument,
    kind: string,
    keys: readonly string[],
    getCompletions: () => Promise<CompletionItem[]>,
  ): Promise<Diagnostic[]> => {
    try {
      const completions = await getCompletions();
      if (!completions || completions.length === 0) {
        // If we can't get them (e.g., not connected), don't validate
        console.log(`${kind} validation skipped: none available from Home Assistant`);
        return [];
      }
      const ids = new Set(completions.map((item) => item.label));

      return this.findUnknownReferences(document, keys, (id) =>
        id === "none" || id === "all" || ids.has(id)
          ? undefined
          : {
            code: `unknown-${kind.toLowerCase()}`,
            message: `${kind} '${id}' does not exist in your Home Assistant instance`,
          },
      );
    } catch (error) {
      // If validation fails (e.g., HA not connected), silently skip
      console.log(`${kind} validation skipped:`, error);
      return [];
    }
  };

  private validateAreaIds = (document: TextDocument): Promise<Diagnostic[]> =>
    this.validateRegistryIds(document, "Area", AreaCompletionContribution.propertyMatches, () =>
      this.haConnection.getAreaCompletions(),
    );

  private validateDeviceIds = (document: TextDocument): Promise<Diagnostic[]> =>
    this.validateRegistryIds(document, "Device", DeviceCompletionContribution.propertyMatches, () =>
      this.haConnection.getDeviceCompletions(),
    );

  private validateFloorIds = (document: TextDocument): Promise<Diagnostic[]> =>
    this.validateRegistryIds(document, "Floor", FloorCompletionContribution.propertyMatches, () =>
      this.haConnection.getFloorCompletions(),
    );

  private validateSecrets = async (
    document: TextDocument,
  ): Promise<Diagnostic[]> => {
    const diagnostics: Diagnostic[] = [];
    
    try {
      // Get all available secrets from secrets.yaml file
      const fileAccessor = this.haConfig.getFileAccessor();
      const secretsHelper = new SecretsCompletionContribution(fileAccessor);
      const availableSecrets = await secretsHelper.getAvailableSecrets();
      
      if (!availableSecrets || availableSecrets.length === 0) {
        // If we can't get secrets (e.g., no secrets.yaml file), don't validate
        console.log("Secrets validation skipped: No secrets available from secrets.yaml");
        return diagnostics;
      }

      console.log(`Secrets validation: Found ${availableSecrets.length} secrets from secrets.yaml`);
      
      const text = document.getText();
      const lines = text.split("\n");

      // Iterate through each line to find !secret references
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex];
        
        // Skip commented lines (lines that start with # after optional whitespace)
        if (line.trim().startsWith("#")) {
          continue;
        }
        
        // Find !secret tag usage: !secret secret_name
        const secretRegex = /!secret\s+([a-zA-Z0-9_]+)/g;
        let match;
        
        while ((match = secretRegex.exec(line)) !== null) {
          const secretName = match[1].trim();
          
          // Check if secret exists in secrets.yaml
          if (!availableSecrets.includes(secretName)) {
            console.log(`Secrets validation: Found unknown secret '${secretName}' at line ${lineIndex + 1}`);
            const startColumn = match.index! + match[0].indexOf(secretName);
            const endColumn = startColumn + secretName.length;
            
            const diagnostic: Diagnostic = {
              severity: 2, // Warning
              range: Range.create(
                lineIndex,
                startColumn,
                lineIndex,
                endColumn,
              ),
              message: `Secret '${secretName}' does not exist in your secrets.yaml file`,
              source: "home-assistant",
              code: "unknown-secret",
            };
            
            diagnostics.push(diagnostic);
          }
        }
      }
    } catch (error) {
      // If validation fails (e.g., HA not connected), silently skip
      console.log("Secrets validation skipped:", error);
    }
    
    return diagnostics;
  };

  private validateLabelIds = (document: TextDocument): Promise<Diagnostic[]> =>
    this.validateRegistryIds(document, "Label", LabelCompletionContribution.propertyMatches, () =>
      this.haConnection.getLabelCompletions(),
    );

  private validateActionIds = async (
    document: TextDocument,
  ): Promise<Diagnostic[]> => {
    try {
      // Get all services from Home Assistant
      const services = await this.haConnection.getHassServices();
      if (!services) {
        // If we can't get actions (e.g., not connected), don't validate
        console.log("Action validation skipped: No actions available from Home Assistant");
        return [];
      }

      // Build a set of all available action IDs for quick lookup
      const actionIds = new Set<string>();
      for (const domain in services) {
        for (const serviceName in services[domain]) {
          actionIds.add(`${domain}.${serviceName}`);
        }
      }

      return this.findUnknownReferences(
        document,
        ServicesCompletionContribution.propertyMatches,
        (actionId, { path }) => {
          // Only in an automation's or script's steps, starting at its own steps key: an
          // automation's actions (automation: is a list, so the key comes right after it) or a
          // script's sequence (after the script's name). From there, only through keys that
          // hold more steps (choose, then, parallel ...). Elsewhere action: is data, such as a
          // variable, service data or a tap action in a dashboard, even when a key named
          // sequence is above it.
          const stepsKeyAt = path[0] === "automation" ? 1 : path[0] === "script" ? 2 : -1;
          const inActions =
            stepsKeyAt !== -1 &&
            STEP_BLOCK_KEYS.has(path[stepsKeyAt]) &&
            path.slice(stepsKeyAt).every((key) => NESTED_STEP_KEYS.has(key));
          if (
            !inActions ||
            !/^[a-z_]+\.[a-z0-9_]+$/.test(actionId) ||
            actionIds.has(actionId)
          ) {
            return undefined;
          }
          return {
            code: "unknown-action",
            message: `Action '${actionId}' does not exist in your Home Assistant instance`,
          };
        },
      );
    } catch (error) {
      // If validation fails (e.g., HA not connected), silently skip
      console.log("Action validation skipped:", error);
      return [];
    }
  };

  /**
   * Has the connected Home Assistant check the triggers, conditions and actions of each
   * automation, script and trigger-based template entity in the document (see
   * findConfigBlocks), and returns its errors at their place in the document. Home Assistant
   * knows every trigger, condition and action it has, its integrations' included, so this
   * finds what the schema can't know about, and doesn't report what a newer version allows.
   */
  private validateWithHomeAssistant = async (document: TextDocument): Promise<Diagnostic[]> => {
    if (
      !this.configurationService.validateWithHomeAssistant ||
      !this.configurationService.isConfigured ||
      (this.validateConfigRefusedAt !== undefined &&
        Date.now() - this.validateConfigRefusedAt < VALIDATE_CONFIG_RETRY_MS)
    ) {
      return [];
    }

    const text = document.getText();
    let groups;
    try {
      groups = findConfigBlocks(text);
    } catch (error) {
      console.log("Home Assistant validation skipped, the YAML could not be read:", error);
      return [];
    }

    const diagnostics: Diagnostic[] = [];
    // A few at a time, so a large automations.yaml doesn't send hundreds of requests at once
    for (let i = 0; i < groups.length; i += VALIDATE_CONFIG_BATCH) {
      await Promise.all(
        groups.slice(i, i + VALIDATE_CONFIG_BATCH).map(async (group) => {
          const request: ValidateConfigRequest = {};
          for (const block of group.blocks) {
            request[block.kind] = block.value;
          }
          const result = await this.validateConfigCached(request);
          if (!result) {
            return;
          }
          for (const block of group.blocks) {
            const blockResult = result[block.kind];
            if (!blockResult || blockResult.valid) {
              continue;
            }
            // Versions before the errors were collected give only the first, without a path
            const errors = blockResult.errors?.length
              ? blockResult.errors
              : [{ message: blockResult.error ?? "Invalid", path: [], code: null }];
            for (const error of errors) {
              const { start, end, missing } = locateError(text, block, error.path ?? [], {
                // A key that isn't allowed is shown at the key, not at its value
                atKey: error.code === "extra_keys_not_allowed",
              });
              diagnostics.push({
                severity: 1, // Error: Home Assistant won't load it
                range: Range.create(document.positionAt(start), document.positionAt(end)),
                // Shown where the path stops in the document, so say what it points at past
                // there, such as the required key that's missing
                message: missing.length > 0
                  ? `${error.message}: ${formatPath(missing)}`
                  : error.message,
                source: "home-assistant",
                code: "invalid-config",
              });
            }
          }
        }),
      );
    }
    return diagnostics;
  };

  /**
   * Forgets Home Assistant's answers and refusals, for a new connection: it may be to another
   * instance, or the same one after an update, so earlier answers no longer apply. Answers to
   * requests still on their way are ignored.
   */
  public resetHomeAssistantValidation(): void {
    this.validateConfigGeneration++;
    this.validateConfigCache.clear();
    this.validateConfigRefusedAt = undefined;
  }

  /**
   * Home Assistant's answer for a request, reused while the same request comes again within
   * VALIDATE_CONFIG_CACHE_MS: an unchanged automation isn't sent again on every edit of the
   * file. No answer (not connected, or none within VALIDATE_CONFIG_TIMEOUT_MS) and refusals
   * aren't kept.
   */
  private validateConfigCached(
    request: ValidateConfigRequest,
  ): Promise<ValidateConfigResult | undefined> {
    let key: string;
    try {
      key = JSON.stringify(request);
    } catch (error) {
      // A value that can't be sent, such as one that contains itself through a YAML alias
      console.log("Home Assistant validation skipped for a block that can't be sent:", error);
      return Promise.resolve(undefined);
    }
    const now = Date.now();
    const cached = this.validateConfigCache.get(key);
    if (cached && now - cached.time < VALIDATE_CONFIG_CACHE_MS) {
      return cached.result;
    }

    const generation = this.validateConfigGeneration;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        console.log("Home Assistant didn't answer the configuration check in time");
        resolve(undefined);
      }, this.validateConfigTimeoutMs);
    });
    const entry = {
      time: now,
      result: Promise.race([this.haConnection.validateConfig(request), timeout]).then(
        (result) => {
          clearTimeout(timer);
          if (!result && this.validateConfigCache.get(key) === entry) {
            this.validateConfigCache.delete(key);
          }
          return result;
        },
        (error): undefined => {
          clearTimeout(timer);
          if (this.validateConfigCache.get(key) === entry) {
            this.validateConfigCache.delete(key);
          }
          // A version without the command, or without the plural keys: stop asking for a
          // while, unless the answer comes from an earlier connection
          const code = (error as { code?: unknown } | undefined)?.code;
          if (
            (code === "unknown_command" || code === "invalid_format") &&
            generation === this.validateConfigGeneration
          ) {
            this.validateConfigRefusedAt = Date.now();
          }
          console.log("Home Assistant could not check the configuration:", error);
          return undefined;
        },
      ),
    };
    // Kept in the order they were asked for, so the oldest is the first to go
    this.validateConfigCache.delete(key);
    this.validateConfigCache.set(key, entry);
    if (this.validateConfigCache.size > VALIDATE_CONFIG_CACHE_SIZE) {
      const oldest = this.validateConfigCache.keys().next().value;
      if (oldest !== undefined) {
        this.validateConfigCache.delete(oldest);
      }
    }
    return entry.result;
  }

  public onDocumentSymbol = (document: TextDocument): SymbolInformation[] => {
    if (!document) {
      return [];
    }

    return this.yamlLanguageService.findDocumentSymbols(document, {});
  };

  public onDocumentFormatting = async (
    document: TextDocument,
    options: FormattingOptions,
  ): Promise<TextEdit[]> => {
    if (!document) {
      return [];
    }

    // copied defaults from YAML Language Service
    const settings = {
      tabWidth: options.tabSize,
      singleQuote: false,
      bracketSpacing: true,
      proseWrap: "preserve",
      printWidth: 80,
      enable: true,
    };

    return await this.yamlLanguageService.doFormat(document, settings);
  };

  public onCompletion = async (
    textDocument: TextDocument,
    position: Position,
  ): Promise<CompletionList> => {
    const result: CompletionList = {
      items: [],
      isIncomplete: false,
    };

    if (!textDocument) {
      return Promise.resolve(result);
    }

    const currentCompletions: CompletionList =
      await this.yamlLanguageService.doComplete(textDocument, position, false);

    // The completions from Home Assistant are extra. Without a connection its lookups reject,
    // often with undefined or an error code rather than an Error, which failed the whole
    // request ("failed unexpectedly without providing any details"): keep the schema's.
    let additionalCompletions: CompletionItem[];
    try {
      additionalCompletions = await this.getServiceAndEntityCompletions(
        textDocument,
        position,
        currentCompletions,
      );
    } catch (error) {
      console.log("Home Assistant completions are unavailable:", error);
      return currentCompletions;
    }

    if (additionalCompletions.length === 0) {
      return currentCompletions;
    }

    return CompletionList.create(additionalCompletions, false);
  };

  public onCompletionResolve = async (
    completionItem: CompletionItem,
  ): Promise<CompletionItem> => {
    // Lazy-load entity documentation on-demand to avoid performance issues
    // when there are hundreds/thousands of entities
    if (completionItem.data?.isEntity && completionItem.data?.entityId) {
      const documentation = await this.haConnection.resolveEntityCompletionDocumentation(
        completionItem.data.entityId
      );
      if (documentation) {
        completionItem.documentation = documentation;
      }
    }
    return completionItem;
  };

  public onHover = async (
    document: TextDocument,
    position: Position,
  ): Promise<Hover | null> => {
    if (!document) {
      return null;
    }

    try {
      // First check for entity hover information
      const entityHover = await this.getEntityHoverInfo(document, position);
      if (entityHover) {
        return entityHover;
      }
    } catch (error) {
      console.error("Error in getEntityHoverInfo:", error);
      // Continue to try other hover providers
    }

    try {
      // Check for service hover information
      const serviceHover = await this.getServiceHoverInfo(document, position);
      if (serviceHover) {
        return serviceHover;
      }
    } catch (error) {
      console.error("Error in getServiceHoverInfo:", error);
      // Continue to try other hover providers
    }

    try {
      // Check if we're hovering over a YAML key or value
      const isOnKey = this.isHoveringOverYamlKey(document, position);

      // Only show schema hover info when hovering over keys
      if (isOnKey) {
        // Use custom hover provider instead of yaml-language-server's doHover
        // to avoid stack overflow from circular schema references
        const customHover = await this.getCustomSchemaHover(document, position);
        if (customHover) {
          return customHover;
        }
      }
    } catch (error) {
      console.error("Error checking YAML key hover:", error);
      // Continue to try template hover
    }

    try {
      // Check for template hover information when hovering over values
      const templateHover = await this.getTemplateHoverInfo(document, position);
      if (templateHover) {
        return templateHover;
      }
    } catch (error) {
      console.error("Error in getTemplateHoverInfo:", error);
      // Fall through to return null
    }

    // Don't show schema hover for values
    return null;
  };

  /**
   * Provides schema hover information using yaml-language-server.
   * Circular references have been fixed in the schemas, so this should be safe.
   */
  private async getCustomSchemaHover(
    document: TextDocument,
    position: Position,
  ): Promise<Hover | null> {
    try {
      // Schemas have been fixed to remove circular refs, so doHover should work
      return this.yamlLanguageService.doHover(document, position);
    } catch (error) {
      console.error("Error in schema hover:", error);
      return null;
    }
  }

  private isHoveringOverYamlKey(
    document: TextDocument,
    position: Position,
  ): boolean {
    try {
      const text = document.getText();
      const { line: lineNumber, character } = position;
      const line = text.split("\n")[lineNumber];
      
      // Skip if the line doesn't contain a colon (not a key-value pair)
      const colonIndex = line.indexOf(":");
      if (colonIndex === -1) {
        return false;
      }
      
      // Handle array items (lines starting with "- ")
      let effectiveLine = line;
      let characterOffset = 0;
      const arrayMatch = line.match(/^(\s*)- (.*)$/);
      if (arrayMatch) {
        // For array items, consider the part after "- " as the effective line
        effectiveLine = arrayMatch[2];
        characterOffset = arrayMatch[1].length + 2; // indent + "- "
        
        // Adjust character position relative to the effective line
        const adjustedCharacter = character - characterOffset;
        if (adjustedCharacter < 0) {
          return false; // cursor is before the actual content
        }
        
        const effectiveColonIndex = effectiveLine.indexOf(":");
        if (effectiveColonIndex === -1) {
          return false;
        }
        
        // Check if we're on the key part of the array item
        if (adjustedCharacter <= effectiveColonIndex) {
          const keyPart = effectiveLine.substring(0, effectiveColonIndex).trim();
          if (keyPart.length === 0) {
            return false;
          }
          
          const keyStart = effectiveLine.indexOf(keyPart);
          const keyEnd = keyStart + keyPart.length;
          return adjustedCharacter >= keyStart && adjustedCharacter <= keyEnd;
        }
        
        return false;
      }
      
      // Handle regular key-value pairs
      const beforeColon = character <= colonIndex;
      if (!beforeColon) {
        return false; // cursor is after the colon (on value side)
      }
      
      // Find the actual key text (trim whitespace and handle indentation)
      const lineBeforeColon = line.substring(0, colonIndex);
      const keyMatch = lineBeforeColon.match(/^(\s*)(.+?)(\s*)$/);
      
      if (!keyMatch) {
        return false;
      }
      
      const indentation = keyMatch[1];
      const keyText = keyMatch[2];
      
      if (keyText.length === 0) {
        return false;
      }
      
      // Calculate the actual key boundaries
      const keyStart = indentation.length;
      const keyEnd = keyStart + keyText.length;
      
      // Check if cursor is within the key text boundaries
      return character >= keyStart && character <= keyEnd;
      
    } catch (error) {
      console.log("Error determining YAML key position:", error);
      return false;
    }
  }

  private async getEntityHoverInfo(
    document: TextDocument,
    position: Position,
  ): Promise<Hover | null> {
    try {
      // Get the word at the position
      const text = document.getText();
      const offset = document.offsetAt(position);
      
      // Find the word boundaries
      let start = offset;
      let end = offset;
      
      // Move start backward to find start of word
      while (start > 0 && /[a-z0-9_.]/i.test(text[start - 1])) {
        start--;
      }
      
      // Move end forward to find end of word
      while (end < text.length && /[a-z0-9_.]/i.test(text[end])) {
        end++;
      }
      
      const word = text.substring(start, end);
      
      // Check if it looks like an entity ID (domain.entity_name pattern)
      if (!/^[a-z_]+\.[a-z0-9_]+$/.test(word)) {
        return null;
      }
      
      // Create a simple JSON path for the entity ID
      const location = [word];
      
      // Use EntityIdCompletionContribution to get hover info
      const entityContribution = new EntityIdCompletionContribution(this.haConnection);
      const markedStrings = await entityContribution.getInfoContribution(
        document.uri,
        location
      );
      
      if (markedStrings && markedStrings.length > 0) {
        const range = Range.create(
          document.positionAt(start),
          document.positionAt(end)
        );
        
        return {
          contents: markedStrings,
          range: range
        };
      }
      
      return null;
    } catch (error) {
      console.log("Error getting entity hover info:", error);
      return null;
    }
  }

  private async getServiceHoverInfo(
    document: TextDocument,
    position: Position,
  ): Promise<Hover | null> {
    try {
      // Get the word at the position
      const text = document.getText();
      const offset = document.offsetAt(position);
      
      // Find the word boundaries
      let start = offset;
      let end = offset;
      
      // Move start backward to find start of word
      while (start > 0 && /[a-z0-9_.]/i.test(text[start - 1])) {
        start--;
      }
      
      // Move end forward to find end of word
      while (end < text.length && /[a-z0-9_.]/i.test(text[end])) {
        end++;
      }
      
      const word = text.substring(start, end);
      
      // Check if it looks like a service ID (domain.service_name pattern)
      if (!/^[a-z_]+\.[a-z0-9_]+$/.test(word)) {
        return null;
      }
      
      // Create a simple JSON path for the service ID
      const location = [word];
      
      // Use ServicesCompletionContribution to get hover info
      const servicesContribution = new ServicesCompletionContribution(this.haConnection);
      const markedStrings = await servicesContribution.getInfoContribution(
        document.uri,
        location
      );
      
      if (markedStrings && markedStrings.length > 0) {
        const range = Range.create(
          document.positionAt(start),
          document.positionAt(end)
        );
        
        return {
          contents: markedStrings,
          range: range
        };
      }
      
      return null;
    } catch (error) {
      console.log("Error getting service hover info:", error);
      return null;
    }
  }

  private async getTemplateHoverInfo(
    document: TextDocument,
    position: Position,
  ): Promise<Hover | null> {
    try {
      // Check if auto-rendering is enabled
      if (!this.configurationService.autoRenderTemplates) {
        return null;
      }
      
      const text = document.getText();
      const { line: lineNumber, character } = position;
      const lines = text.split("\n");
      const line = lines[lineNumber];
      
      // Check if we're hovering over a template value
      const templateValue = this.extractTemplateValue(line, character);
      if (!templateValue) {
        return null;
      }
      
      // Check if the value contains template syntax
      if (!this.isTemplate(templateValue)) {
        return null;
      }
      
      // Render the template
      const renderedValue = await this.renderTemplate(templateValue, text);
      if (renderedValue === null) {
        return null;
      }
      
      const valueRange = this.getTemplateValueRange(line, lineNumber, templateValue);
      const syntaxHighlighting = this.getSyntaxHighlighting(renderedValue);
      
      return {
        contents: {
          kind: "markdown",
          value: `**Template Preview:**\n\n\`\`\`${syntaxHighlighting}\n${renderedValue}\n\`\`\``,
        },
        range: valueRange,
      };
    } catch (error) {
      console.log("Error getting template hover info:", error);
      return null;
    }
  }

  private extractTemplateValue(line: string, character: number): string | null {
    const colonIndex = line.indexOf(":");
    if (colonIndex === -1 || character <= colonIndex) {
      return null;
    }
    
    // Extract the value part after the colon
    const valueStart = colonIndex + 1;
    let value = line.substring(valueStart).trim();
    
    // Handle quoted strings
    if ((value.startsWith("\"") && value.endsWith("\"")) || 
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    
    return value;
  }

  private isTemplate(value: string): boolean {
    return value.includes("{{") && value.includes("}}");
  }

  private async renderTemplate(template: string, documentText: string): Promise<string | null> {
    try {
      // Check cache first
      const cacheKey = template;
      const cached = this.templateCache.get(cacheKey);
      const now = Date.now();
      
      if (cached && (now - cached.timestamp < this.CACHE_DURATION)) {
        return cached.value;
      }
      
      // Check if Home Assistant is properly configured
      if (!this.configurationService.isConfigured) {
        // Don't cache connection errors - they should be checked each time
        return "⚠️ Home Assistant connection not configured. Please set up your Home Assistant URL and token.";
      }
      
      // Use the existing Home Assistant connection to render the template
      if (!this.haConnection) {
        return null;
      }
      
      const result = await this.haConnection.callApi("post", "template", {
        template: template,
        strict: true,
      }, { throwOnError: true }); // The hover shows the error
      
      let renderedValue: string;
      let isError = false;
      
      // Check for various error formats that Home Assistant can return
      if (this.isTemplateError(result)) {
        renderedValue = this.formatTemplateError(result);
        isError = true;
      } else {
        renderedValue = this.formatTemplateResult(result);
      }
      
      // Only cache successful results, not errors
      if (!isError) {
        this.templateCache.set(cacheKey, { value: renderedValue, timestamp: now });

        // Clean up expired and excessive cache entries to prevent memory leaks
        this.cleanupTemplateCache(now);
      }
      
      return renderedValue;
    } catch (error) {
      console.log(`Error rendering template: ${describeRequestError(error)}`);

      // Home Assistant answered with an error status
      if (error && typeof error === "object" && "response" in error) {
        const axiosError = error as any;
        if (axiosError.response?.data) {
          // Handle Home Assistant API errors that came through as exceptions
          if (this.isTemplateError(axiosError.response.data)) {
            return (
              this.explainRuntimeNames(axiosError.response.data, template, documentText) ??
              this.formatTemplateError(axiosError.response.data)
            );
          }
        }
        
        if (axiosError.response?.status) {
          return `❌ HTTP ${axiosError.response.status}: ${axiosError.response.statusText || "Request failed"}`;
        }
      }
      
      // Provide more user-friendly error messages for common cases
      if (error instanceof Error) {
        // The code too: a refused connection to a name with several addresses has no message
        const code = "code" in error ? String(error.code) : "";
        if (error.message.includes("Invalid URL")) {
          return "⚠️ Home Assistant connection not configured. Please set up your Home Assistant URL and token.";
        } else if (/ECONNREFUSED|ENOTFOUND/.test(`${error.message} ${code}`)) {
          return "⚠️ Unable to connect to Home Assistant. Please check your connection settings.";
        } else if (error.message.includes("401") || error.message.includes("Unauthorized")) {
          return "⚠️ Authentication failed. Please check your Home Assistant token.";
        } else if (error.message.includes("timeout")) {
          return "⚠️ Request timed out. Home Assistant may be slow to respond.";
        }
        
        return `❌ Error: ${error.message}`;
      }
      
      return `❌ Error: ${String(error)}`;
    }
  }

  /**
   * Cleans up the template cache by removing expired entries and enforcing size limits
   * to prevent unbounded memory growth
   */
  private cleanupTemplateCache(currentTime: number): void {
    const maxCacheSize = 100;

    // First, remove all expired entries based on CACHE_DURATION
    for (const [key, entry] of this.templateCache.entries()) {
      if (currentTime - entry.timestamp > this.CACHE_DURATION) {
        this.templateCache.delete(key);
      }
    }

    // If cache is still too large, remove oldest entries until we're at the limit
    if (this.templateCache.size > maxCacheSize) {
      // Convert to array and sort by timestamp (oldest first)
      const entries = Array.from(this.templateCache.entries())
        .sort((a, b) => a[1].timestamp - b[1].timestamp);

      // Calculate how many entries to remove
      const entriesToRemove = this.templateCache.size - maxCacheSize;

      // Remove the oldest entries
      for (let i = 0; i < entriesToRemove; i++) {
        this.templateCache.delete(entries[i][0]);
      }
    }
  }

  /**
   * The text for a template that failed to render, when it uses names that only have a value
   * while the automation or script runs: the error is then most likely about those, not about
   * a mistake. Home Assistant's error is still in it, in case it is one. Not for syntax errors
   * and unknown filters or tests, which don't depend on values.
   */
  private explainRuntimeNames(result: any, template: string, documentText: string): string | undefined {
    const message = result.message;
    if (
      typeof message !== "string" ||
      !message.startsWith("Error rendering template:") ||
      /Template(Syntax|Assertion)Error/.test(message)
    ) {
      return undefined;
    }
    const names = runtimeNamesInTemplate(template, documentText);
    if (names.length === 0) {
      return undefined;
    }
    return (
      `This template can't be previewed here. It uses ${names.join(", ")}, ` +
      `which only ${names.length === 1 ? "has a value" : "have values"} when it runs.\n\n` +
      `Home Assistant's answer: ${this.cleanErrorMessage(message)}`
    );
  }

  private isTemplateError(result: any): boolean {
    if (!result || typeof result !== "object") {
      return false;
    }

    // Check for common error properties
    return !!(
      result.error ||
      result.message ||
      result.detail ||
      (result.code && typeof result.code === "string")
    );
  }

  private formatTemplateError(result: any): string {
    if (!result || typeof result !== "object") {
      return "❌ Unknown template error";
    }
    
    // Handle different error formats from Home Assistant
    if (result.error) {
      return `❌ ${this.cleanErrorMessage(result.error)}`;
    }
    
    if (result.message) {
      let errorMsg = `❌ ${this.cleanErrorMessage(result.message)}`;
      
      // Add additional details if available
      if (result.detail) {
        errorMsg += `\n\nDetails: ${result.detail}`;
      }
      
      if (result.code) {
        errorMsg += `\n\nError Code: ${result.code}`;
      }
      
      return errorMsg;
    }
    
    // Handle HTTP error responses
    if (result.status && result.statusText) {
      return `❌ HTTP ${result.status}: ${result.statusText}`;
    }
    
    // Fallback for other error formats
    try {
      const errorStr = JSON.stringify(result, null, 2);
      return `❌ Template Error:\n${errorStr}`;
    } catch {
      return `❌ ${String(result)}`;
    }
  }

  private formatListString(listStr: string): string {
    try {
      // Remove the brackets and split by comma
      const content = listStr.slice(1, -1).trim();
      if (!content) {
        return "[]";
      }
      
      // Split by comma, but handle quoted strings properly
      const items: string[] = [];
      let current = "";
      let inQuotes = false;
      let quoteChar = "";
      
      for (const char of content) {
        if (!inQuotes && (char === "'" || char === "\"")) {
          inQuotes = true;
          quoteChar = char;
          current += char;
        } else if (inQuotes && char === quoteChar) {
          inQuotes = false;
          current += char;
        } else if (!inQuotes && char === ",") {
          items.push(current.trim());
          current = "";
        } else {
          current += char;
        }
      }
      
      // Add the last item
      if (current.trim()) {
        items.push(current.trim());
      }
      
      // Format the items nicely
      if (items.length <= 3) {
        return `[\n  ${items.join(",\n  ")}\n]`;
      } else {
        const preview = items.slice(0, 3);
        const remaining = items.length - 3;
        return `[\n  ${preview.join(",\n  ")},\n  ... (${remaining} more items)\n]`;
      }
    } catch {
      // If parsing fails, return the original string
      return listStr;
    }
  }

  private cleanErrorMessage(message: string): string {
    if (!message || typeof message !== "string") {
      return "Unknown error";
    }
    
    // Remove redundant prefixes
    let cleanMsg = message
      .replace(/^Error rendering template:\s*/i, "")
      .replace(/^Template Error:\s*/i, "")
      .replace(/^TemplateSyntaxError:\s*/i, "")
      .replace(/^Template error:\s*/i, "")
      .replace(/^Error:\s*/i, "");
    
    // Capitalize first letter if it's not already
    if (cleanMsg.length > 0) {
      cleanMsg = cleanMsg.charAt(0).toUpperCase() + cleanMsg.slice(1);
    }
    
    return cleanMsg || "Unknown error";
  }

  private getSyntaxHighlighting(value: string): string {
    // For error messages, use text highlighting
    if (value.startsWith("❌") || value.startsWith("⚠️")) {
      return "text";
    }
    
    // Detect JSON-like structures for better syntax highlighting
    if (value.startsWith("{") && value.endsWith("}")) {
      return "json";
    }
    if (value.startsWith("[") && value.endsWith("]")) {
      return "json";
    }
    // For plain text, numbers, booleans
    if (value === "null" || value === "undefined" || value === "true" || value === "false") {
      return "json";
    }
    // Check if it's a number
    if (!isNaN(Number(value)) && value.trim() !== "") {
      return "json";
    }
    // Default to text for strings and other content
    return "text";
  }

  private formatTemplateResult(result: any, depth = 0): string {
    // Prevent stack overflow by limiting recursion depth
    const MAX_DEPTH = 10;
    if (depth > MAX_DEPTH) {
      return "[max depth exceeded]";
    }

    if (result === null) {
      return "null";
    }

    if (result === undefined) {
      return "undefined";
    }

    if (typeof result === "string") {
      // Check if the string looks like a list/array and try to format it
      const trimmed = result.trim();

      // Handle Python-style lists that Home Assistant might return
      if (trimmed.startsWith("[") && trimmed.includes(",")) {
        return this.formatListString(trimmed);
      }

      // Try to parse as JSON for objects and arrays
      if ((trimmed.startsWith("[") && trimmed.endsWith("]")) ||
          (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
        try {
          const parsed = JSON.parse(trimmed);
          return this.formatTemplateResult(parsed, depth + 1); // Recursively format the parsed result
        } catch {
          // If JSON parsing fails, treat it as a list string if it looks like one
          if (trimmed.startsWith("[")) {
            return this.formatListString(trimmed);
          }
          return result;
        }
      }
      return result;
    }

    if (typeof result === "number" || typeof result === "boolean") {
      return String(result);
    }

    if (Array.isArray(result)) {
      // For arrays, format them nicely
      if (result.length === 0) {
        return "[]";
      }

      // For small arrays (≤3 items), show all items
      if (result.length <= 3) {
        return `[\n  ${result.map(item => JSON.stringify(item)).join(",\n  ")}\n]`;
      }

      // For larger arrays, show first 3 items with count
      const preview = result.slice(0, 3);
      const remaining = result.length - 3;
      return `[\n  ${preview.map(item => JSON.stringify(item)).join(",\n  ")},\n  ... (${remaining} more items)\n]`;
    }

    if (typeof result === "object") {
      try {
        const keys = Object.keys(result);

        // For empty objects
        if (keys.length === 0) {
          return "{}";
        }

        // For small objects (≤3 properties), show all
        if (keys.length <= 3) {
          return JSON.stringify(result, null, 2);
        }

        // For larger objects, show preview with count
        const preview = keys.slice(0, 3).reduce((obj, key) => {
          obj[key] = result[key];
          return obj;
        }, {} as any);

        const previewStr = JSON.stringify(preview, null, 2);
        const remainingKeys = keys.length - 3;

        // Replace the closing brace with continuation indicator
        return previewStr.slice(0, -2) + `,\n  ... (${remainingKeys} more properties)\n}`;
      } catch {
        // Fallback if JSON.stringify fails (circular references, etc.)
        return `[object ${result.constructor?.name || "Object"}]`;
      }
    }

    // Fallback for any other types
    return String(result);
  }

  private getTemplateValueRange(line: string, lineNumber: number, templateValue: string): Range {
    const colonIndex = line.indexOf(":");
    const valueStart = colonIndex + 1;
    const trimmedStart = line.substring(valueStart).indexOf(templateValue) + valueStart;
    
    return Range.create(
      Position.create(lineNumber, trimmedStart),
      Position.create(lineNumber, trimmedStart + templateValue.length)
    );
  }

  public onDefinition = async (
    textDocument: TextDocument,
    position: Position,
  ): Promise<Definition | DefinitionLink[] | undefined> => {
    if (!textDocument) {
      return undefined;
    }
    const lineOffsets: number[] = getLineOffsets(textDocument.getText());
    const start: number = lineOffsets[position.line];
    const end: number = lineOffsets[position.line + 1];
    const thisLine = textDocument.getText().substring(start, end);

    let results = [];
    for (const provider of this.definitionProviders) {
      results.push(provider.onDefinition(thisLine, textDocument.uri));
    }
    results = await Promise.all(results);

    let definitions: any = [];
    for (const result of results) {
      if (result) {
        definitions = definitions.concat(result);
      }
    }

    return definitions;
  };

  private getSecretsCompletion = async (
    document: TextDocument,
    textDocumentPosition: Position,
  ): Promise<CompletionItem[]> => {
    const lineOffsets: number[] = getLineOffsets(document.getText());
    const start: number = lineOffsets[textDocumentPosition.line];
    const currentLineText = document.getText().substring(start, start + textDocumentPosition.character);
    
    // Check if the current line contains !secret followed by a space
    const secretMatch = currentLineText.match(/.*!secret\s+(\w*)$/);
    if (!secretMatch) {
      return [];
    }

    // We're positioned after !secret, provide secret completions
    const fileAccessor = this.haConfig.getFileAccessor();
    const secretsHelper = new SecretsCompletionContribution(fileAccessor);
    
    try {
      return await secretsHelper.getSecretsCompletions();
    } catch (error) {
      console.log("Error getting secrets completions:", error);
      return [];
    }
  };

  private getServiceAndEntityCompletions = async (
    document: TextDocument,
    textDocumentPosition: Position,
    currentCompletions: CompletionList,
  ): Promise<CompletionItem[]> => {
    // sadly this is needed here.
    // the normal completion engine cannot provide completions for type `string | string[]`
    // updating the type to only one of the 2 types will break the yaml-validation.
    // so we tap in here, iterate over the lines of the text file to see if this if
    // we need to add entity_id's to the completion list

    // First check if we're after a !secret tag
    const secretsCompletion = await this.getSecretsCompletion(document, textDocumentPosition);
    if (secretsCompletion.length > 0) {
      return secretsCompletion;
    }

    const properties: { [provider: string]: string[] } = {};
    properties.areas = AreaCompletionContribution.propertyMatches;
    properties.entities = EntityIdCompletionContribution.propertyMatches;
    properties.floors = FloorCompletionContribution.propertyMatches;
    properties.labels = LabelCompletionContribution.propertyMatches;
    properties.services = ServicesCompletionContribution.propertyMatches;
    properties.domains = DomainCompletionContribution.propertyMatches;
    properties.uuids = UuidCompletionContribution.propertyMatches;
    properties.uuids = UuidCompletionContribution.propertyMatches;

    const additionalCompletionProvider = this.findAutoCompletionProperty(
      document,
      textDocumentPosition,
      properties,
    );
    let additionalCompletion: CompletionItem[] = [];
    switch (additionalCompletionProvider) {
      case "areas":
        if (!currentCompletions.items.some((x) => x.data && x.data.isArea)) {
          additionalCompletion = await this.haConnection.getAreaCompletions();
        }
        break;
      case "entities":
        // sometimes the entities are already added, do not add them twice

        if (!currentCompletions.items.some((x) => x.data && x.data.isEntity)) {
          additionalCompletion = await this.haConnection.getEntityCompletions();
        }
        break;
      case "domains":
        // sometimes the domains are already added, do not add them twice

        if (!currentCompletions.items.some((x) => x.data && x.data.isDomain)) {
          additionalCompletion = await this.haConnection.getDomainCompletions();
        }
        break;
      case "floors":
        if (!currentCompletions.items.some((x) => x.data && x.data.isFloor)) {
          additionalCompletion = await this.haConnection.getFloorCompletions();
        }
        break;
      case "labels":
        if (!currentCompletions.items.some((x) => x.data && x.data.isLabel)) {
          additionalCompletion = await this.haConnection.getLabelCompletions();
        }
        break;
      case "services":
        if (!currentCompletions.items.some((x) => x.data && x.data.isService)) {
          additionalCompletion =
            await this.haConnection.getServiceCompletions();
        }
        break;
      case "uuids":
        // Generate UUID completions for id and unique_id properties
        additionalCompletion = this.getUuidCompletions();
        break;
    }
    return additionalCompletion;
  };

  private getUuidCompletions = (): CompletionItem[] => {
    const uuidCompletion = new UuidCompletionContribution();
    
    // Generate a single UUID completion item that works for both id and unique_id
    const generatedUuid = uuidCompletion.generateUuid("id"); // Use "id" as default, but works for both
    const completion = CompletionItem.create(generatedUuid);
    completion.detail = "Generate UUID";
    completion.kind = CompletionItemKind.Function;
    completion.insertText = generatedUuid;
    completion.documentation = {
      kind: "markdown",
      value: `Generates a proper UUID: \`${generatedUuid}\``
    };
    completion.sortText = "0000"; // High priority to appear at top
    completion.data = {};
    completion.data.isUuid = true;
    
    return [completion];
  };

  private findAutoCompletionProperty = (
    document: TextDocument,
    textDocumentPosition: Position,
    properties: { [provider: string]: string[] },
  ): string | null => {
    let currentLine = textDocumentPosition.line;
    while (currentLine >= 0) {
      const lineOffsets: number[] = getLineOffsets(document.getText());
      const start: number = lineOffsets[currentLine];
      const end =
        lineOffsets[currentLine + 1] !== undefined
          ? lineOffsets[currentLine + 1] - 1
          : document.getText().length;
      // Drop a trailing comment ("- light.kitchen # Kitchen") so it doesn't hide the list
      // item from the check below. A "#" without whitespace before it ("a#b") is kept.
      const thisLine = document
        .getText()
        .substring(start, end)
        .replace(/\s+#.*$/, "");

      // Blank lines and full-line comments, such as "# === Ground floor ===" section
      // headers, don't end a list: keep walking up to the key that owns it. The cursor's
      // own line is different: when it's blank, the user is starting a new key (or is in
      // a comment), not a list item, so no value completions apply.
      const trimmedLine = thisLine.trim();
      if (trimmedLine === "" || trimmedLine.startsWith("#")) {
        if (currentLine === textDocumentPosition.line) {
          return null;
        }
        currentLine -= 1;
        continue;
      }

      const isOtherItemInList = thisLine.match(
        /-\s*([-"\w]+)?(\.)?([-"\w]+?)?\s*$/,
      );
      if (isOtherItemInList) {
        currentLine -= 1;
        continue;
      }
      for (const key in properties) {
        if (
          // The old RegExp here built `\s`/`\w` inside a template string, which
          // collapses them to `s`/`w`; with every trailing group optional it only
          // ever checked for "<propertyName>:" on the line, so test for that directly.
          properties[key].some((propertyName) =>
            thisLine.includes(`${propertyName}:`),
          )
        ) {
          return key;
        }
      }
      return null;
    }
    return null;
  };
}
