/**
 * Automation and script conditions
 * Source: https://github.com/home-assistant/core/blob/dev/homeassistant/helpers/config_validation.py
 */
import {
  Data,
  DeviceTrackerEntities,
  DynamicTemplate,
  Entities,
  IncludeList,
  Input,
  InputDatetimeEntity,
  InputNumberEntity,
  Integer,
  IntegrationTriggerOrCondition,
  NumberEntity,
  PersonEntities,
  SensorEntity,
  State,
  Target,
  Template,
  Time,
  TimePeriod,
  ZoneEntities,
} from "../types";

export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

interface ConditionMetadata {
  /**
   * Note displayed in the Home Assistant automation editor.
   * https://www.home-assistant.io/docs/automation/editor/#adding-notes-to-an-automation
   */
  note?: string;
}

export type Condition =
  | IntegrationCondition
  | AndCondition
  | AndShorthandCondition
  | DeviceCondition
  | DynamicTemplate
  | Input
  | NotCondition
  | NotShorthandCondition
  | NumericStateCondition
  | OrCondition
  | OrShorthandCondition
  | ShorthandCondition
  | StateCondition
  | SunCondition
  | TemplateCondition
  | TimeCondition
  | TriggerCondition
  | ZoneCondition;

/**
 * A condition an integration provides, such as temperature.is_value.
 * They select what to check with target, and take their settings from options.
 * Source: https://github.com/home-assistant/core/blob/dev/homeassistant/helpers/condition/models.py
 */
export interface IntegrationCondition extends ConditionMetadata {
  /**
   * Alias for the condition.
   */
  alias?: string;

  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean | Template;

  /**
   * The integration and name of the condition, for example temperature.is_value.
   */
  condition: IntegrationTriggerOrCondition;

  /**
   * The entities, devices, areas, floors or labels the condition checks.
   */
  target?: Target;

  /**
   * Settings for this condition. Which options exist depends on the condition.
   */
  options?: Data;
}

export interface ShorthandCondition extends ConditionMetadata {
  /**
   * Alias for the and condition.
   */
  alias?: string;

  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;

  /**
   * The template condition has a shorthand notation that can be used to make your scripts and automations shorter.
   * https://www.home-assistant.io/docs/scripts/conditions/#template-condition-shorthand-notation
   */
  condition: DynamicTemplate;
}

export interface AndCondition extends ConditionMetadata {
  /**
   * Alias for the and condition.
   */
  alias?: string;

  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;

  /**
   * Test multiple conditions in one condition statement. Passes if all embedded conditions are valid.
   * https://www.home-assistant.io/docs/scripts/conditions/#and-condition
   */
  condition: "and";

  /**
   * Test multiple conditions in one condition statement. Passes if all embedded conditions are valid.
   * https://www.home-assistant.io/docs/scripts/conditions/#and-condition
   */
  conditions: Condition | Condition[] | IncludeList;
}

export interface AndShorthandCondition extends ConditionMetadata {
  /**
   * Alias for the and condition.
   */
  alias?: string;
  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;

  /**
   * Test multiple conditions in one condition statement. Passes if all embedded conditions are valid.
   * https://www.home-assistant.io/docs/scripts/conditions/#and-condition
   */
  and: Condition | Condition[] | IncludeList;
}

/**
 * @TJS-additionalProperties true
 */
export interface DeviceCondition extends ConditionMetadata {
  /**
   * Alias for the device condition.
   */
  alias?: string;
  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;

  /**
   * Device conditions encompass a set of properties that are defined by an integration.
   * In contrast to state conditions, device conditions are tied to a device and not necessarily an entity. To use a device trigger, set up an automation through the browser frontend.
   */
  condition?: "device";

  /**
   * The internal ID of the device to preform a conditional test on.
   */
  device_id: string;

  /**
   * The integration domain this device condition is provided by.
   */
  domain: string;
}

export interface NotCondition extends ConditionMetadata {
  /**
   * Alias for the not condition.
   */
  alias?: string;
  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;

  /**
   * Test multiple conditions in one condition statement. Passes if all embedded conditions are not valid.
   * https://www.home-assistant.io/docs/scripts/conditions/#not-condition
   */
  condition: "not";

  /**
   * Test multiple conditions in one condition statement. Passes if all embedded conditions are not valid.
   * https://www.home-assistant.io/docs/scripts/conditions/#not-condition
   */
  conditions: Condition | Condition[] | IncludeList;
}

export interface NotShorthandCondition extends ConditionMetadata {
  /**
   * Alias for the not condition.
   */
  alias?: string;

  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;
  /**
   * Test multiple conditions in one condition statement. Passes if all embedded conditions are not valid.
   * https://www.home-assistant.io/docs/scripts/conditions/#not-condition
   */
  not: Condition | Condition[] | IncludeList;
}

export interface NumericStateCondition extends ConditionMetadata {
  /**
   * Alias for the numeric state condition.
   */
  alias?: string;
  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;

  /**
   * This type of condition attempts to parse the state of the specified entity as a number, and triggers if the value matches the thresholds.
   * https://www.home-assistant.io/docs/scripts/conditions/#numeric-state-condition
   */
  condition: "numeric_state";

  /**
   * Passes if the numeric state of the given entity (or entities) is above the given threshold.
   * https://www.home-assistant.io/docs/scripts/conditions/#numeric-state-condition
   */
  above?: number | InputNumberEntity | NumberEntity | SensorEntity;

  /**
   * Passes if the numeric state of the given entity (or entities) is below the given threshold.
   * https://www.home-assistant.io/docs/scripts/conditions/#numeric-state-condition
   */
  below?: number | InputNumberEntity | NumberEntity | SensorEntity;

  /**
   * The entity ID or list of entity IDs to test the numeric state against.
   * https://www.home-assistant.io/docs/scripts/conditions/#numeric-state-condition
   */
  entity_id: Entities;

  /**
   * An optional value template to use as the numeric state value.
   * https://www.home-assistant.io/docs/scripts/conditions/#numeric-state-condition
   */
  value_template?: Template;

  /**
   * Use the value of a specific entity attribute to test against, instead of the entity state.
   * https://www.home-assistant.io/docs/scripts/conditions/#numeric-state-condition
   */
  attribute?: string;
}

export interface OrCondition extends ConditionMetadata {
  /**
   * Alias for the or condition.
   */
  alias?: string;
  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;

  /**
   * Test multiple conditions in one condition statement. Passes if any embedded condition is valid.
   * https://www.home-assistant.io/docs/scripts/conditions/#or-condition
   */
  condition: "or";

  /**
   * Test multiple conditions in one condition statement. Passes if any embedded condition is valid.
   * https://www.home-assistant.io/docs/scripts/conditions/#or-condition
   */
  conditions: Condition | Condition[] | IncludeList;
}

export interface OrShorthandCondition extends ConditionMetadata {
  /**
   * Alias for the or condition.
   */
  alias?: string;

  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;
  /**
   * Test multiple conditions in one condition statement. Passes if any embedded condition is valid.
   * https://www.home-assistant.io/docs/scripts/conditions/#or-condition
   */
  or: Condition | Condition[] | IncludeList;
}

export interface StateCondition extends ConditionMetadata {
  /**
   * Alias for the state condition.
   */
  alias?: string;

  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;
  /**
   * Tests if an entity (or entities) is in a specified state.
   * https://www.home-assistant.io/docs/scripts/conditions/#state-condition
   */
  condition: "state";

  /**
   * The entity ID or list of entity IDs to test the state against.
   * https://www.home-assistant.io/docs/scripts/conditions/#state-condition
   */
  entity_id: Entities;

  /**
   * The state the entity (or entities) must have for this condition to pass.
   * https://www.home-assistant.io/docs/scripts/conditions/#state-condition
   */
  state: State | State[];

  /**
   * The amount of time the entity (or entities) state must be held until this condition passes.
   * https://www.home-assistant.io/docs/scripts/conditions/#state-condition
   */
  for?: TimePeriod | Template;

  /**
   * Use the value of a specific entity attribute to test against, instead of the entity state.
   * https://www.home-assistant.io/docs/scripts/conditions/#state-condition
   */
  attribute?: string;

  /**
   * How to match in case this condition has multiple entity listed: "all" all entities have to match the state, "any" if any of the entities match the state.
   * https://www.home-assistant.io/docs/scripts/conditions/#state-condition
   */
  match?: "any" | "all";
}

export interface SunCondition extends ConditionMetadata {
  /**
   * Alias for the sun condition.
   */
  alias?: string;

  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;
  /**
   * The sun state can be used to test if the sun has set or risen.
   * https://www.home-assistant.io/docs/scripts/conditions/#sun-condition
   */
  condition: "sun";

  /**
   * Conditionally test if is currently is before sunrise or sunset.
   * Note that if only before key is used, the condition will be true from midnight until sunrise/sunset.
   * https://www.home-assistant.io/docs/scripts/conditions/#sun-condition
   */
  before?: "sunset" | "sunrise";

  /**
   * Optional offset from the sunrise or sunset. For example "-00:45:00" will conditionally test 45 minutes before sunrise or sunset.
   * https://www.home-assistant.io/docs/scripts/conditions/#sun-condition
   */
  before_offset?: TimePeriod;

  /**
   * Conditionally test if is currently is after sunrise or sunset.
   * Note that if only after key is used, the condition will be true from sunset/sunrise until midnight.
   * https://www.home-assistant.io/docs/scripts/conditions/#sun-condition
   */
  after?: "sunset" | "sunrise";

  /**
   * Optional offset from the sunrise or sunset. For example "-00:45:00" will conditionally test 45 minutes before sunrise or sunset.
   * https://www.home-assistant.io/docs/scripts/conditions/#sun-condition
   */
  after_offset?: TimePeriod;
}

export interface TemplateCondition extends ConditionMetadata {
  /**
   * Alias for the template condition.
   */
  alias?: string;

  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;
  /**
   * The template condition tests if the given template renders a value equal to true. This is achieved by having the template result in a true boolean expression or by having the template render ‘true’.
   * https://www.home-assistant.io/docs/scripts/conditions/#template-condition
   */
  condition: "template";

  /**
   * The template to render for this condition. The condition will pass if the result is true.
   * https://www.home-assistant.io/docs/scripts/conditions/#template-condition
   */
  value_template?: Template;
}

export interface TimeCondition extends ConditionMetadata {
  /**
   * Alias for the time condition.
   */
  alias?: string;

  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;
  /**
   * The time condition can test if it is after a specified time, before a specified time or if it is a certain day of the week.
   * https://www.home-assistant.io/docs/scripts/conditions/#time-condition
   */
  condition: "time";

  /**
   * Conditionally check if it is currently before a certain time of day.
   * Note that if only before key is used, the condition will be true from midnight until the specified time.
   * https://www.home-assistant.io/docs/scripts/conditions/#time-condition
   *
   * @TJS-pattern ^((input_datetime|sensor)\.(?!_)[\da-z_]+(?<!_)|(?:[01]?\d|2[0123]):(?:[012345]\d)(:(?:[012345]\d))?)$
   */
  before?: Time | InputDatetimeEntity | SensorEntity;

  /**
   * Conditionally check if it is currently after a certain time of day.
   * Note that if only after key is used, the condition will be true from the specified time until midnight.
   * https://www.home-assistant.io/docs/scripts/conditions/#time-condition
   *
   * @TJS-pattern ^((input_datetime|sensor)\.(?!_)[\da-z_]+(?<!_)|(?:[01]?\d|2[0123]):(?:[012345]\d)(:(?:[012345]\d))?)$
   */
  after?: Time | InputDatetimeEntity | SensorEntity;

  /**
   * Days of the week this condition can be valid.
   * https://www.home-assistant.io/docs/scripts/conditions/#time-condition
   */
  weekday?: Weekday | Weekday[];
}

export interface TriggerCondition extends ConditionMetadata {
  /**
   * Alias for the trigger condition.
   */
  alias?: string;

  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;
  /**
   * The trigger condition can test if this automation was triggered by a specific trigger.
   * https://www.home-assistant.io/docs/scripts/conditions/#trigger-condition
   */
  condition: "trigger";

  /**
   * The ID (or IDs) of the triggers to test against if they have triggered this automation.
   * https://www.home-assistant.io/docs/scripts/conditions/#trigger-condition
   */
  id: string | string[] | Integer | Integer[];
}

export interface ZoneCondition extends ConditionMetadata {
  /**
   * Alias for the zone condition.
   */
  alias?: string;

  condition: "zone";

  /**
   * Every individual condition can be disabled, without removing it.
   * https://www.home-assistant.io/docs/scripts/conditions/#disabling-a-condition
   */
  enabled?: boolean;

  /**
   * The entity ID(s) of the device tracker(s).
   * https://www.home-assistant.io/docs/scripts/conditions/#zone-condition
   *
   * @TJS-pattern ^(device_tracker|person)\.(?!_)[\da-z_]+(?<!_)\s?(?:,\s?(device_tracker|person)\.(?!_)[\da-z_]+(?<!_))*$
   * @items.pattern ^(device_tracker|person)\.(?!_)[\da-z_]+(?<!_)$
   */
  entity_id: DeviceTrackerEntities | PersonEntities;

  /**
   * The zone(s) conditionally check against for the given device tracker(s).
   * https://www.home-assistant.io/docs/scripts/conditions/#zone-condition
   */
  zone: ZoneEntities;
}
