/**
 * The OpenAI-compatible gateways EzraBot offers, as OpenBot names them. Plain data without zod,
 * so the PC page reads it without loading any schema.
 */

/** The AWS Regions where Amazon Bedrock takes a Bedrock API key, as OpenBot lists them (commercial Regions only). */
export const BEDROCK_REGIONS = [
  { code: 'us-east-1', name: 'US East (N. Virginia)' },
  { code: 'us-west-2', name: 'US West (Oregon)' },
  { code: 'ca-central-1', name: 'Canada (Central)' },
  { code: 'sa-east-1', name: 'South America (São Paulo)' },
  { code: 'eu-central-1', name: 'Europe (Frankfurt)' },
  { code: 'eu-central-2', name: 'Europe (Zurich)' },
  { code: 'eu-north-1', name: 'Europe (Stockholm)' },
  { code: 'eu-south-1', name: 'Europe (Milan)' },
  { code: 'eu-south-2', name: 'Europe (Spain)' },
  { code: 'eu-west-1', name: 'Europe (Ireland)' },
  { code: 'eu-west-2', name: 'Europe (London)' },
  { code: 'eu-west-3', name: 'Europe (Paris)' },
  { code: 'ap-northeast-1', name: 'Asia Pacific (Tokyo)' },
  { code: 'ap-northeast-2', name: 'Asia Pacific (Seoul)' },
  { code: 'ap-northeast-3', name: 'Asia Pacific (Osaka)' },
  { code: 'ap-south-1', name: 'Asia Pacific (Mumbai)' },
  { code: 'ap-south-2', name: 'Asia Pacific (Hyderabad)' },
  { code: 'ap-southeast-1', name: 'Asia Pacific (Singapore)' },
  { code: 'ap-southeast-2', name: 'Asia Pacific (Sydney)' },
] as const;
export type BedrockRegion = (typeof BEDROCK_REGIONS)[number]['code'];
export const BEDROCK_REGION_CODES = BEDROCK_REGIONS.map(region => region.code) as [BedrockRegion, ...BedrockRegion[]];

/** bedrock-runtime's OpenAI-compatible address in a Region. */
export const bedrockAddress = (region: BedrockRegion): string => `https://bedrock-runtime.${region}.amazonaws.com/openai/v1`;

export const COMPATIBLE_PRESET_IDS = ['openrouter', 'trustedrouter', 'privatemode', 'bedrock', 'litellm', 'custom'] as const;
export type CompatiblePresetId = (typeof COMPATIBLE_PRESET_IDS)[number];

/**
 * An OpenAI-compatible gateway. A preset without `editableUrl` always
 * connects to its own address; Bedrock's is the address of the chosen Region.
 */
export type CompatiblePreset = { label: string; baseUrl: string; defaultModel: string; editableUrl: boolean; regions: boolean };

export const COMPATIBLE_PRESETS: Record<CompatiblePresetId, CompatiblePreset> = {
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', defaultModel: 'anthropic/claude-sonnet-5.5', editableUrl: false, regions: false },
  trustedrouter: { label: 'TrustedRouter', baseUrl: 'https://api.trustedrouter.com/v1', defaultModel: 'anthropic/claude-sonnet-5.5', editableUrl: false, regions: false },
  privatemode: { label: 'Privatemode AI', baseUrl: 'https://proxyless-api.privatemode.ai/v1', defaultModel: 'glm-latest', editableUrl: false, regions: false },
  bedrock: { label: 'Amazon Bedrock', baseUrl: bedrockAddress('us-east-1'), defaultModel: 'global.anthropic.claude-sonnet-5-5', editableUrl: false, regions: true },
  litellm: { label: 'LiteLLM', baseUrl: 'http://127.0.0.1:4000/v1', defaultModel: '', editableUrl: true, regions: false },
  custom: { label: 'Serveur compatible OpenAI', baseUrl: '', defaultModel: '', editableUrl: true, regions: false },
};

/**
 * The services of the decision model: those that speak OpenRouter's Decisions API. OpenRouter connects to its own
 * address; `custom` takes the address of a proxy the person gives.
 */
export const DECISION_PRESET_IDS = ['openrouter', 'custom'] as const satisfies readonly CompatiblePresetId[];
export type DecisionPresetId = (typeof DECISION_PRESET_IDS)[number];
/** The decision model the card starts with: Google's Gemini Decision 2, through OpenRouter. */
export const DECISION_DEFAULT_MODEL = 'google/gemini-decision-2';

/** The address a locked preset connects to, or null for a preset whose address the person gives. */
export function presetAddress(preset: CompatiblePresetId, region: BedrockRegion | undefined): string | null {
  const entry = COMPATIBLE_PRESETS[preset];
  if (entry.editableUrl) return null;
  return entry.regions ? bedrockAddress(region ?? BEDROCK_REGION_CODES[0]) : entry.baseUrl;
}

/** The preset an address was made from, and its Region for Bedrock. Any other address is `custom`. */
export function presetOf(baseUrl: string): { preset: CompatiblePresetId; region?: BedrockRegion } {
  const region = BEDROCK_REGION_CODES.find(code => bedrockAddress(code) === baseUrl);
  if (region) return { preset: 'bedrock', region };
  const preset = COMPATIBLE_PRESET_IDS.find(id => id !== 'custom' && id !== 'bedrock' && COMPATIBLE_PRESETS[id].baseUrl === baseUrl);
  return { preset: preset ?? 'custom' };
}
