import { HassServices } from "home-assistant-js-websocket";

export interface ReloadAction {
  domain: string;
  service: string;
}

/** An entry of GET /api/services */
export interface DomainServices {
  domain: string;
  services: HassServices[string];
}

/** The answer to a request for the reload actions: they, or why they can't be listed */
export type ReloadActionsResult =
  | { success: true; actions: ReloadAction[] }
  | { success: false; error: string };

/** How a service call went. connectionLost: it ended without an answer from Home Assistant */
export type ServiceCallResult =
  | { success: true }
  | { success: false; error: string; connectionLost: boolean };

interface Field {
  required?: boolean;
  fields?: Record<string, Field>;
}

// A section groups fields, so a field can have fields of its own
function needsInput(fields: Record<string, Field> | undefined): boolean {
  return Object.values(fields ?? {}).some((field) => field?.required || needsInput(field?.fields));
}

/**
 * The actions that reload something and can be called as they are. Those that need to be told
 * what to reload, with a target or a required field, are left out: homeassistant.reload_config_entry,
 * for example.
 */
export function findReloadActions(domains: DomainServices[]): ReloadAction[] {
  return domains.flatMap(({ domain, services }) =>
    Object.entries(services)
      .filter(
        ([service, description]) =>
          /^reload(_|$)/.test(service) && !description.target && !needsInput(description.fields),
      )
      .map(([service]) => ({ domain, service })),
  );
}
