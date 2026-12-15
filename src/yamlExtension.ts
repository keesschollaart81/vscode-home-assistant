import picomatch from "picomatch";
import * as vscode from "vscode";

/**
 * Red Hat's YAML extension (redhat.vscode-yaml) also checks files in the home-assistant language
 * since its version 2.0.0. It matches them against SchemaStore by file name, so it reported
 * Home Assistant files against unrelated schemas: a blueprint against the "Torque Blueprint"
 * schema, template.yaml against the AWS SAM one. This extension already checks these files
 * against Home Assistant's schemas.
 *
 * A schema another extension contributes through Red Hat's API comes before SchemaStore, so
 * this contributes a schema that accepts anything for each open home-assistant document, unless
 * the user's yaml.schemas setting gives it one. Red Hat's own checks of the YAML syntax are
 * unchanged.
 */
export const YAML_EXTENSION_ID = "redhat.vscode-yaml";

/** The contributor's name, which is also the scheme of the schema URIs it hands out */
export const CONTRIBUTOR = "home-assistant";
export const SCHEMA_URI = `${CONTRIBUTOR}://schemas/home-assistant-file.json`;

/** Accepts any document: Home Assistant's schemas are this extension's own to check */
export const SCHEMA_CONTENT = JSON.stringify({
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "Home Assistant configuration (checked by HA Config)",
});

/** The part of Red Hat's extension API this uses */
interface YamlExtensionApi {
  registerContributor(
    schema: string,
    requestSchema: (resource: string) => string | undefined,
    requestSchemaContent: (uri: string) => string | undefined,
  ): boolean;
}

/** The yaml.schemas setting: a schema's URI or path, and the file pattern or patterns it applies to */
export type YamlSchemasSetting = Record<string, string | readonly string[]>;

/**
 * Whether the yaml.schemas setting associates a schema with a resource, matched as Red Hat's
 * server matches it (yaml-language-server's FilePatternAssociation): against the resource's URI,
 * each pattern prefixed with `**` and a slash after a leading slash is dropped, and a pattern
 * starting with `!` excludes what it matches.
 */
export function yamlSchemasMatch(resource: string, schemas: YamlSchemasSetting | undefined): boolean {
  for (const patterns of Object.values(schemas ?? {})) {
    const include: string[] = [];
    const exclude: string[] = [];
    for (let pattern of typeof patterns === "string" ? [patterns] : patterns) {
      if (typeof pattern !== "string") {
        continue;
      }
      const negated = pattern.startsWith("!");
      if (negated) {
        pattern = pattern.substring(1);
      }
      if (pattern.startsWith("/")) {
        pattern = pattern.substring(1);
      }
      if (pattern.length > 0) {
        (negated ? exclude : include).push(`**/${pattern}`);
      }
    }
    try {
      if (
        include.length > 0 &&
        picomatch(include, { noglobstar: false })(resource) &&
        !(exclude.length > 0 && picomatch(exclude, { noglobstar: false })(resource))
      ) {
        return true;
      }
    } catch {
      // Red Hat ignores a pattern it can't parse, so this does too
    }
  }
  return false;
}

/**
 * The schema for a resource Red Hat asks about: ours for a home-assistant document, else none.
 * None either when the user's yaml.schemas setting gives the document a schema: Red Hat asks this
 * before it looks at that setting, and with none from here it uses that schema, which comes
 * before SchemaStore's.
 */
export function schemaForResource(
  resource: string,
  documents: readonly { uri: vscode.Uri; languageId: string }[],
  yamlSchemas: () => YamlSchemasSetting | undefined = () =>
    vscode.workspace.getConfiguration("yaml").get<YamlSchemasSetting>("schemas"),
): string | undefined {
  const document = documents.find((d) => d.uri.toString() === resource);
  if (document?.languageId !== "home-assistant") {
    return undefined;
  }
  return yamlSchemasMatch(resource, yamlSchemas()) ? undefined : SCHEMA_URI;
}

/**
 * Registers the contributor with Red Hat's YAML extension, if it's installed and running or about
 * to run. Returns whether it is registered, now or before.
 *
 * Red Hat's extension starts when a home-assistant document opens, as this one does. It isn't
 * started here before that: it runs a language server of its own, which isn't needed until then.
 */
export async function claimHomeAssistantFiles(
  getExtension: (id: string) => vscode.Extension<unknown> | undefined = (id) =>
    vscode.extensions.getExtension(id),
  documents: () => readonly { uri: vscode.Uri; languageId: string }[] = () =>
    vscode.workspace.textDocuments,
): Promise<boolean> {
  const extension = getExtension(YAML_EXTENSION_ID);
  if (!extension) {
    return false;
  }
  const homeAssistantDocumentOpen = documents().some((d) => d.languageId === "home-assistant");
  if (!extension.isActive && !homeAssistantDocumentOpen) {
    return false;
  }
  const api = (await extension.activate()) as YamlExtensionApi | undefined;
  if (typeof api?.registerContributor !== "function") {
    return false;
  }
  // Red Hat's API can't ask for open documents to be checked again, and it needn't. Its server
  // applies SchemaStore schemas only once it has fetched the SchemaStore catalogue, while it
  // starts, and then checks every open document again; this runs as soon as its activate()
  // resolves, before that. When it's running already, a document opening asks this contributor
  // for its schema, and this registers on that same open event, before the request arrives.
  // registerContributor returns false when it's registered already, for example after Red Hat's
  // extension was enabled again.
  api.registerContributor(
    CONTRIBUTOR,
    (resource) => schemaForResource(resource, documents()),
    (uri) => (uri === SCHEMA_URI ? SCHEMA_CONTENT : undefined),
  );
  return true;
}

/**
 * Claims the files now, when a home-assistant document opens, and when extensions change, in
 * case Red Hat's YAML extension is installed or enabled later
 */
export function claimHomeAssistantFilesWhenAvailable(): vscode.Disposable {
  const claim = () =>
    claimHomeAssistantFiles().catch((error: unknown) =>
      console.log(`Could not hand Home Assistant files to Red Hat's YAML extension: ${String(error)}`),
    );
  void claim();
  return vscode.Disposable.from(
    vscode.extensions.onDidChange(() => void claim()),
    vscode.workspace.onDidOpenTextDocument((document) => {
      if (document.languageId === "home-assistant") {
        void claim();
      }
    }),
  );
}
