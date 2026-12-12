import { strict as assert } from "node:assert";
import { ConfigurationService } from "../../language-service/src/configuration";

// The language server's settings keep their values when an update leaves them out: the auth
// middleware sends only the credentials, which mustn't turn a setting back on

suite("Configuration settings", () => {
  const update = (service: ConfigurationService, settings: Record<string, unknown>): void =>
    service.updateConfiguration({ settings: { "vscode-ha-config": settings } });

  test("are on until a setting turns them off", () => {
    const service = new ConfigurationService();
    assert.equal(service.validateWithHomeAssistant, true);
    assert.equal(service.useSystemCertificates, true);
    assert.equal(service.autoRenderTemplates, true);
  });

  test("keep a value an update leaves out", () => {
    const service = new ConfigurationService();
    update(service, {
      validateWithHomeAssistant: false,
      useSystemCertificates: false,
      autoRenderTemplates: false,
    });
    // As the auth middleware sends: the credentials and nothing else
    update(service, { longLivedAccessToken: "token", hostUrl: "https://ha.local:8123" });
    assert.equal(service.validateWithHomeAssistant, false);
    assert.equal(service.useSystemCertificates, false);
    assert.equal(service.autoRenderTemplates, false);

    update(service, { validateWithHomeAssistant: true });
    assert.equal(service.validateWithHomeAssistant, true);
  });
});
