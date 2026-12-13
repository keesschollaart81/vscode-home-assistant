<h1 align="center">

<img src="https://raw.githubusercontent.com/jlusky/vscode-ha-config/dev/assets/header.png" width="720" alt="HA Config - Home Assistant Configuration for Visual Studio Code"/>

</h1>

# About

HA Config is a VS Code extension for editing your [Home Assistant](https://www.home-assistant.io/) configuration. It understands Home Assistant's YAML, including `!include`, `!secret` and the other tags. As you edit, it checks your files against Home Assistant's schemas and offers completions and documentation. When you connect it to your Home Assistant instance, it also completes and checks entity IDs, actions, areas and other IDs against that instance, and renders templates. The [Features](#features) section below shows all of it.

## Why this fork

This is a fork of [Home Assistant Config Helper](https://github.com/keesschollaart81/vscode-home-assistant) by Kees Schollaart, which many people relied on for years. The original extension hasn't had a release since 2.2.0 in November 2025, while Home Assistant keeps adding and changing its configuration options. This fork exists to keep the extension maintained:

- Its schemas keep up with current Home Assistant, so valid configuration isn't reported as an error.
- It fixes bugs, including fixes found in other forks of the original.
- It keeps its dependencies up to date, including the YAML engine behind validation and completion.
- It adds features, such as a separate Home Assistant connection for each workspace and comments that silence warnings.

It's published as a separate extension, `blown.vscode-ha-config`, and doesn't update the original. If you're switching from the original:

- Uninstall or disable `keesschollaart.vscode-home-assistant` first. With both enabled you get every warning and completion twice.
- Settings and commands start with `vscode-ha-config.` instead of `vscode-home-assistant.`, and settings from the original aren't read, so set them again. The `HASS_SERVER`, `HASS_TOKEN` and `SUPERVISOR_TOKEN` environment variables work as before.

# Getting started

1. Install via the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=blown.vscode-ha-config), or from [Open VSX](https://open-vsx.org/extension/blown/vscode-ha-config) for VS Code–compatible editors such as VSCodium

2. Open your (local copy of the) Home Assistant Configuration with VS Code

3. Connect to Home Assistant: run **Home Assistant: Manage Home Assistant Authentication** from the Command Palette (Ctrl+Shift+P, or Cmd+Shift+P on macOS), choose **Set Token**, and enter your instance URL and a [Long-Lived Access Token](https://www.home-assistant.io/docs/authentication/#your-account-profile). They're kept in your operating system's credential store, not in your settings.

   To give a workspace its own instance, or to use environment variables, see [the How-To in the Wiki](https://github.com/jlusky/vscode-ha-config/wiki/Configure-connection-and-authentication)

4. Continue reading in the Wiki:

   - [Configure connection and authentication](https://github.com/jlusky/vscode-ha-config/wiki/Configure-connection-and-authentication)
   - [VS Code Remote SSH](https://github.com/jlusky/vscode-ha-config/wiki/VS-Code-Remote-SSH)
   - [Your config, local or remote?](https://github.com/jlusky/vscode-ha-config/wiki/Your-config,-local-or-remote%3F)
   - [The troubleshooting guide](https://github.com/jlusky/vscode-ha-config/wiki/Troubleshooting)

# Features

## Completion for Entity IDs, Actions, Scenes and Triggers

When connected with your Home Assistant server, entity IDs and actions will be auto-completed.

<img src="https://raw.githubusercontent.com/jlusky/vscode-ha-config/dev/assets/entity_service_completion.gif">

## Completion & Validation for Configuration & Lovelace Schema

Most of the scheme's of Home Assistant will be validated and things like properties, values and enums will be auto-completed. This extension understands the behaviour of Home Assistant '!include...' behaviour and use this to provide scoped validation for all your files.

<img src="https://raw.githubusercontent.com/jlusky/vscode-ha-config/dev/assets/schema_validation_completion.gif">

Deprecation Warnings:

<img src="https://raw.githubusercontent.com/jlusky/vscode-ha-config/dev/assets/deprecation-warnings.png">

Schema Documentation

<img src="https://raw.githubusercontent.com/jlusky/vscode-ha-config/dev/assets/schema-documentation.png">

## Go to Definition for Includes

Easy navigate between your files references via the different !include... tags using 'f12' / 'Go to Definition'.

<img src="https://raw.githubusercontent.com/jlusky/vscode-ha-config/dev/assets/go_to_definition.gif">

## Snippets

Snippets allow you to create commonly used data structures very quickly.

<img src="https://raw.githubusercontent.com/jlusky/vscode-ha-config/dev/assets/snippet.gif">

## Commands

Commands allow you to quickly interact with Home Assistant! Find them using Cmd+shift+P and type 'Home Assistant'

## Checks by your Home Assistant instance

When connected, the extension has Home Assistant itself check the triggers, conditions and actions of automations, scripts and trigger-based template entities as you edit them, and shows its errors in the editor. Blocks that use `!secret`, `!include` or other tags, and blueprints, aren't checked. Turn this off with the `vscode-ha-config.validateWithHomeAssistant` setting.

## Ignoring validation warnings

When connected, the extension warns about entities, areas, devices, floors, labels, actions and secrets that your Home Assistant instance doesn't have. To silence a warning for something that exists elsewhere, for example on another instance or not created yet, add a comment:

```yaml
# homeassistant:ignore light.remote_one, light.remote_two

automation:
  - alias: Example
    triggers:
      - trigger: state
        entity_id: light.remote_one # silenced by the ignore at the top

      - trigger: state
        entity_id: light.staging # homeassistant:disable-line

      - trigger: state
        # homeassistant:disable-next-line
        entity_id: light.not_created_yet

    # homeassistant:disable
    conditions:
      - condition: state
        entity_id: light.only_on_remote
        state: "on"
    # homeassistant:enable
```

| Comment | Silences |
| --- | --- |
| `# homeassistant:ignore <id>, <id>, …` | The listed IDs, anywhere in the file |
| `# homeassistant:disable-line` | Every warning on the same line |
| `# homeassistant:disable-next-line` | Every warning on the next line |
| `# homeassistant:disable` … `# homeassistant:enable` | Every warning between them, or to the end of the file without `enable` |

These comments only silence the warnings above. Schema errors, such as an unknown option, are still reported.

## Render templates

Evaluate Jinja templates via Home Assistant's API and see how they would render: hover over a template to see it rendered, or run **Home Assistant: Render Template**. Turn off rendering on hover with the `vscode-ha-config.autoRenderTemplates` setting.

![image](https://user-images.githubusercontent.com/6755359/69496084-6b089d80-0ece-11ea-8496-50251b91732f.png)

# Contribution

- [How to update the schemas](https://github.com/jlusky/vscode-ha-config/wiki/HowTo:-Update-the-schema's)
- [Local Development](https://github.com/jlusky/vscode-ha-config/wiki/Local-development-of-this-Extension)

# Release Notes

Read all the recent changes in the [GitHub releases section](https://github.com/jlusky/vscode-ha-config/releases)

# Feedback / Ideas

Create an [issue](https://github.com/jlusky/vscode-ha-config/issues/new/choose).

# Telemetry

The extension sends telemetry to an Azure Application Insights resource owned by
this extension's publisher, using
[@vscode/extension-telemetry](https://github.com/microsoft/vscode-extension-telemetry).
It sends:

- **Activation:** one `extension.activate` event each time the extension starts.
- **Errors:** VS Code reports errors that the extension doesn't handle, with the
  error message and stack trace.

The library adds its
[common properties](https://github.com/microsoft/vscode-extension-telemetry#common-properties)
to every event:

- Extension name and version
- VS Code version, product, UI kind and commit
- VS Code's machine ID and session ID, and whether it's a new install
- Operating system, platform version and architecture
- Remote connection type, such as SSH or WSL

The extension doesn't send your configuration or entity names, or anything about
your Home Assistant instance. An error message could include details of what
failed, such as a file name.

Telemetry follows VS Code's `telemetry.telemetryLevel` setting: set it to `off`
and the extension sends nothing, or to `error` to send only error reports. See VS Code's
[telemetry documentation](https://code.visualstudio.com/docs/configure/telemetry)
for details.
