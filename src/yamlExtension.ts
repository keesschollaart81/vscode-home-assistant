import * as vscode from "vscode";

/**
 * Red Hat's YAML extension (redhat.vscode-yaml) also checks files in the home-assistant language
 * since its version 2.0.0. It matches them against SchemaStore by file name, so it reported
 * Home Assistant files against unrelated schemas: a blueprint against the "Torque Blueprint"
 * schema, template.yaml against the AWS SAM one. This extension already checks these files
 * against Home Assistant's schemas.
 *
 * A schema another extension contributes through Red Hat's API comes before SchemaStore, so
 * this contributes a schema that accepts anything for each open home-assistant document. Red
 * Hat's own checks of the YAML syntax are unchanged.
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

/** The schema for a resource Red Hat asks about: ours for a home-assistant document, else none */
export function schemaForResource(
  resource: string,
  documents: readonly { uri: vscode.Uri; languageId: string }[],
): string | undefined {
  const document = documents.find((d) => d.uri.toString() === resource);
  return document?.languageId === "home-assistant" ? SCHEMA_URI : undefined;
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
