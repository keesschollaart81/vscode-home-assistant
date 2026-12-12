import * as assert from "assert";
import * as path from "path";
import { HomeAssistantConfiguration } from "../../language-service/src/haConfig/haConfig";
import { FileAccessor } from "../../language-service/src/fileAccessor";

const workspaceUri = "file:///workspace";

/**
 * An in-memory configuration folder. Files are keyed by their path relative
 * to the workspace, as the language server's file accessor gives them.
 */
class MockFileAccessor implements FileAccessor {
  public constructor(public files: Record<string, string>) {}

  public getFileContents(fileName: string): Promise<string> {
    return Promise.resolve(this.files[fileName] ?? "");
  }

  public getFilesInFolder(subFolder: string): Promise<string[]> {
    return Promise.resolve(
      Object.keys(this.files).filter((f) => f.startsWith(subFolder)),
    );
  }

  public getFilesInFolderRelativeFrom(
    subFolder: string,
    relativeFrom: string,
  ): Promise<string[]> {
    const folder = this.getRelativePath(relativeFrom, subFolder);
    return this.getFilesInFolder(folder + path.sep);
  }

  public getFilesInFolderRelativeFromAsFileUri(): Promise<string[]> {
    return Promise.resolve([]);
  }

  public getRelativePath(relativeFrom: string, filename: string): string {
    return path.join(path.dirname(relativeFrom), filename);
  }

  public getRelativePathAsFileUri(
    relativeFrom: string,
    filename: string,
  ): string {
    return `${workspaceUri}/${this.getRelativePath(relativeFrom, filename)}`;
  }

  public fromUriToLocalPath(uri: string): string {
    if (!uri.startsWith(`${workspaceUri}/`)) {
      throw new Error(`Not a workspace file: ${uri}`);
    }
    // Local paths as the server gives them on Windows.
    return uri.substring(workspaceUri.length + 1).replace(/\//g, "\\");
  }
}

suite("Single file updates and rediscovery", () => {
  let fileAccessor: MockFileAccessor;
  let haConfig: HomeAssistantConfiguration;

  setup(async () => {
    fileAccessor = new MockFileAccessor({
      "configuration.yaml": "automation: !include automations.yaml\n",
      "automations.yaml": "- alias: test\n  triggers: []\n  actions: []\n",
    });
    haConfig = new HomeAssistantConfiguration(fileAccessor);
    await haConfig.discoverFiles();
  });

  test("Editing a known file without new includes finds no new files", async () => {
    fileAccessor.files["automations.yaml"] =
      "- alias: changed\n  triggers: []\n  actions: []\n";

    const result = await haConfig.updateFile(`${workspaceUri}/automations.yaml`);

    assert.deepStrictEqual(result, { isValidYaml: true, newFilesFound: false });
  });

  test("Adding an include to a known file finds the new file", async () => {
    fileAccessor.files["scripts.yaml"] = "say_hi:\n  sequence: []\n";
    fileAccessor.files["configuration.yaml"] =
      "automation: !include automations.yaml\nscript: !include scripts.yaml\n";

    const result = await haConfig.updateFile(
      `${workspaceUri}/configuration.yaml`,
    );

    assert.deepStrictEqual(result, { isValidYaml: true, newFilesFound: true });
  });

  test("A file outside the configuration asks for rediscovery only once", async () => {
    fileAccessor.files["copy/automations.yaml"] = "- alias: copy\n";
    const uri = `${workspaceUri}/copy/automations.yaml`;

    const first = await haConfig.updateFile(uri);
    await haConfig.discoverFiles();
    const second = await haConfig.updateFile(uri);
    const third = await haConfig.updateFile(uri);

    assert.strictEqual(first.newFilesFound, true);
    assert.strictEqual(second.newFilesFound, false);
    assert.strictEqual(third.newFilesFound, false);
  });

  test("Closing a file outside the configuration lets it be checked again", async () => {
    const uri = `${workspaceUri}/other.yaml`;
    fileAccessor.files["other.yaml"] = "foo: bar\n";

    await haConfig.updateFile(uri);
    haConfig.removeFile(uri);
    const afterReopen = await haConfig.updateFile(uri);

    assert.strictEqual(afterReopen.newFilesFound, true);
  });

  test("A known file in a subfolder is found by its Windows path", async () => {
    fileAccessor.files["packages/lights.yaml"] = "light: []\n";
    fileAccessor.files["configuration.yaml"] =
      "automation: !include automations.yaml\nhomeassistant:\n  packages:\n    lights: !include packages/lights.yaml\n";
    await haConfig.discoverFiles();

    const result = await haConfig.updateFile(
      `${workspaceUri}/packages/lights.yaml`,
    );

    assert.deepStrictEqual(result, { isValidYaml: true, newFilesFound: false });
  });

  test("Untitled documents skip file discovery", async () => {
    const result = await haConfig.updateFile("untitled:Untitled-1");

    assert.deepStrictEqual(result, { isValidYaml: true, newFilesFound: false });
  });
});
