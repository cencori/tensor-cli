// Open-weight and third-party models. Where a provider publishes no output cap, maxOutputTokens equals the
// context window (output shares the window). Hosts such as Cerebras or Groq may cap lower than these model limits.
export interface OpenSourceModelInfo {
  name: string;
  displayName: string;
  provider: string;
  contextWindow: number;
  maxOutputTokens: number;
  description: string;
}

export const DEFAULT_OPEN_SOURCE_CONTEXT_WINDOW = 131072;
export const DEFAULT_OPEN_SOURCE_MAX_OUTPUT_TOKENS = 8192;

export const OPEN_SOURCE_MODELS_CONTEXT_WINDOW: Record<string, OpenSourceModelInfo> = {
  // DeepSeek
  "deepseek-v4.1-flash": {
    name: "deepseek-v4.1-flash",
    displayName: "DeepSeek V4.1 Flash",
    provider: "DeepSeek",
    contextWindow: 1000000,
    maxOutputTokens: 384000,
    description: "Latest fast DeepSeek model.",
  },
  // unverified
  "deepseek-v4-pro": {
    name: "deepseek-v4-pro",
    displayName: "DeepSeek V4 Pro",
    provider: "DeepSeek",
    contextWindow: 1000000,
    maxOutputTokens: 384000,
    description: "DeepSeek V4 flagship.",
  },
  // unverified
  "deepseek-v4-flash": {
    name: "deepseek-v4-flash",
    displayName: "DeepSeek V4 Flash",
    provider: "DeepSeek",
    contextWindow: 1000000,
    maxOutputTokens: 384000,
    description: "DeepSeek V4 fast model.",
  },
  // unverified
  "deepseek-chat": {
    name: "deepseek-chat",
    displayName: "DeepSeek Chat",
    provider: "DeepSeek",
    contextWindow: 1000000,
    maxOutputTokens: 384000,
    description: "API alias for the current DeepSeek chat model.",
  },
  // unverified
  "deepseek-reasoner": {
    name: "deepseek-reasoner",
    displayName: "DeepSeek Reasoner",
    provider: "DeepSeek",
    contextWindow: 1000000,
    maxOutputTokens: 384000,
    description: "API alias for the current DeepSeek reasoning model.",
  },
  // unverified
  "deepseek-v3.2": {
    name: "deepseek-v3.2",
    displayName: "DeepSeek V3.2",
    provider: "DeepSeek",
    contextWindow: 131072,
    maxOutputTokens: 65536,
    description: "DeepSeek V3.2.",
  },
  // unverified
  "deepseek-v3.2-exp": {
    name: "deepseek-v3.2-exp",
    displayName: "DeepSeek V3.2 Exp",
    provider: "DeepSeek",
    contextWindow: 131072,
    maxOutputTokens: 65536,
    description: "Experimental DeepSeek V3.2.",
  },
  // unverified
  "deepseek-v3.1": {
    name: "deepseek-v3.1",
    displayName: "DeepSeek V3.1",
    provider: "DeepSeek",
    contextWindow: 131072,
    maxOutputTokens: 65536,
    description: "DeepSeek V3.1.",
  },
  // unverified
  "deepseek-v3": {
    name: "deepseek-v3",
    displayName: "DeepSeek V3",
    provider: "DeepSeek",
    contextWindow: 131072,
    maxOutputTokens: 8192,
    description: "DeepSeek V3 (incl. 0324 update).",
  },
  // unverified
  "deepseek-r1-0528": {
    name: "deepseek-r1-0528",
    displayName: "DeepSeek R1 0528",
    provider: "DeepSeek",
    contextWindow: 163840,
    maxOutputTokens: 65536,
    description: "DeepSeek R1 reasoning model, May 2025 update.",
  },
  // unverified
  "deepseek-r1": {
    name: "deepseek-r1",
    displayName: "DeepSeek R1",
    provider: "DeepSeek",
    contextWindow: 131072,
    maxOutputTokens: 65536,
    description: "DeepSeek R1 reasoning model.",
  },

  // Kimi (Moonshot AI)
  "kimi-k3": {
    name: "kimi-k3",
    displayName: "Kimi K3",
    provider: "Moonshot AI",
    contextWindow: 1048576,
    maxOutputTokens: 131072,
    description: "Moonshot flagship, 2.8T-parameter open-weight model.",
  },
  // unverified
  "kimi-k2.7-code": {
    name: "kimi-k2.7-code",
    displayName: "Kimi K2.7 Code",
    provider: "Moonshot AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Coding-focused K2-family model.",
  },
  // unverified
  "kimi-k2.6": {
    name: "kimi-k2.6",
    displayName: "Kimi K2.6",
    provider: "Moonshot AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "General-purpose K2-family model.",
  },
  // unverified
  "kimi-k2.5": {
    name: "kimi-k2.5",
    displayName: "Kimi K2.5",
    provider: "Moonshot AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Multimodal K2-family model; sources list 33K-262K output.",
  },
  // unverified
  "kimi-k2-thinking": {
    name: "kimi-k2-thinking",
    displayName: "Kimi K2 Thinking",
    provider: "Moonshot AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "K2 reasoning model.",
  },
  // unverified
  "kimi-k2-0905": {
    name: "kimi-k2-0905",
    displayName: "Kimi K2 0905",
    provider: "Moonshot AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "K2 update with 256K context.",
  },
  // unverified
  "kimi-k2-0711": {
    name: "kimi-k2-0711",
    displayName: "Kimi K2 0711",
    provider: "Moonshot AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Original Kimi K2 release.",
  },

  // MiniMax (output limits unverified)
  // unverified
  "minimax-m3": {
    name: "minimax-m3",
    displayName: "MiniMax M3",
    provider: "MiniMax",
    contextWindow: 1000000,
    maxOutputTokens: 131072,
    description: "Latest M-series model for agentic reasoning and coding.",
  },
  // unverified
  "minimax-m2.7": {
    name: "minimax-m2.7",
    displayName: "MiniMax M2.7",
    provider: "MiniMax",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "M2.7 flagship.",
  },
  // unverified
  "minimax-m2.7-highspeed": {
    name: "minimax-m2.7-highspeed",
    displayName: "MiniMax M2.7 Highspeed",
    provider: "MiniMax",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "Faster M2.7.",
  },
  // unverified
  "minimax-m2.5": {
    name: "minimax-m2.5",
    displayName: "MiniMax M2.5",
    provider: "MiniMax",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "M2.5 model.",
  },
  // unverified
  "minimax-m2.5-highspeed": {
    name: "minimax-m2.5-highspeed",
    displayName: "MiniMax M2.5 Highspeed",
    provider: "MiniMax",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "Faster M2.5.",
  },
  // unverified
  "minimax-m2.1": {
    name: "minimax-m2.1",
    displayName: "MiniMax M2.1",
    provider: "MiniMax",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "M2.1 model.",
  },
  // unverified
  "minimax-m2.1-highspeed": {
    name: "minimax-m2.1-highspeed",
    displayName: "MiniMax M2.1 Highspeed",
    provider: "MiniMax",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "Faster M2.1.",
  },
  // unverified
  "minimax-m2.1-lightning": {
    name: "minimax-m2.1-lightning",
    displayName: "MiniMax M2.1 Lightning",
    provider: "MiniMax",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "Alias for faster M2.1.",
  },
  // unverified
  "minimax-m2": {
    name: "minimax-m2",
    displayName: "MiniMax M2",
    provider: "MiniMax",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "Legacy M2 model.",
  },

  // Perplexity Sonar (only Sonar Pro publishes an output cap; others assumed equal to context)
  "sonar-pro": {
    name: "sonar-pro",
    displayName: "Sonar Pro",
    provider: "Perplexity",
    contextWindow: 200000,
    maxOutputTokens: 8000,
    description: "Advanced search model.",
  },
  // unverified
  "sonar-pro-search": {
    name: "sonar-pro-search",
    displayName: "Sonar Pro Search",
    provider: "Perplexity",
    contextWindow: 200000,
    maxOutputTokens: 8000,
    description: "Sonar Pro with agentic search.",
  },
  // unverified
  "sonar": {
    name: "sonar",
    displayName: "Sonar",
    provider: "Perplexity",
    contextWindow: 128000,
    maxOutputTokens: 128000,
    description: "Lightweight search model.",
  },
  // unverified
  "sonar-reasoning-pro": {
    name: "sonar-reasoning-pro",
    displayName: "Sonar Reasoning Pro",
    provider: "Perplexity",
    contextWindow: 128000,
    maxOutputTokens: 128000,
    description: "Reasoning model with chain of thought.",
  },
  // unverified
  "sonar-reasoning": {
    name: "sonar-reasoning",
    displayName: "Sonar Reasoning",
    provider: "Perplexity",
    contextWindow: 128000,
    maxOutputTokens: 128000,
    description: "Reasoning search model.",
  },
  // unverified
  "sonar-deep-research": {
    name: "sonar-deep-research",
    displayName: "Sonar Deep Research",
    provider: "Perplexity",
    contextWindow: 128000,
    maxOutputTokens: 128000,
    description: "Exhaustive research model.",
  },

  // Z.ai GLM
  "glm-5.3": {
    name: "glm-5.3",
    displayName: "GLM-5.3",
    provider: "Z.ai",
    contextWindow: 1048576,
    maxOutputTokens: 131072,
    description: "Flagship reasoning model with 1M context.",
  },
  // unverified
  "glm-5.2": {
    name: "glm-5.2",
    displayName: "GLM-5.2",
    provider: "Z.ai",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "GLM-5 family model.",
  },
  "glm-5.1": {
    name: "glm-5.1",
    displayName: "GLM-5.1",
    provider: "Z.ai",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "GLM-5 family model.",
  },
  // unverified
  "glm-5-turbo": {
    name: "glm-5-turbo",
    displayName: "GLM-5 Turbo",
    provider: "Z.ai",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "Fast GLM-5 variant.",
  },
  "glm-5": {
    name: "glm-5",
    displayName: "GLM-5",
    provider: "Z.ai",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "744B MoE model.",
  },
  // unverified
  "glm-4.7-flash": {
    name: "glm-4.7-flash",
    displayName: "GLM-4.7 Flash",
    provider: "Z.ai",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "Light GLM-4.7.",
  },
  "glm-4.7": {
    name: "glm-4.7",
    displayName: "GLM-4.7",
    provider: "Z.ai",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "GLM-4.7 model.",
  },
  // unverified
  "zai-glm-4.7": {
    name: "zai-glm-4.7",
    displayName: "GLM-4.7 (Cerebras ID)",
    provider: "Z.ai",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "Cerebras hosts it with lower limits; free tier 8,192.",
  },
  "glm-4.6": {
    name: "glm-4.6",
    displayName: "GLM-4.6",
    provider: "Z.ai",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "GLM-4.6 model.",
  },
  // unverified
  "zai-glm-4.6": {
    name: "zai-glm-4.6",
    displayName: "GLM-4.6 (Cerebras ID)",
    provider: "Z.ai",
    contextWindow: 204800,
    maxOutputTokens: 131072,
    description: "Cerebras-hosted GLM-4.6.",
  },
  "glm-4.5-air": {
    name: "glm-4.5-air",
    displayName: "GLM-4.5 Air",
    provider: "Z.ai",
    contextWindow: 131072,
    maxOutputTokens: 98304,
    description: "Lightweight GLM-4.5.",
  },
  "glm-4.5": {
    name: "glm-4.5",
    displayName: "GLM-4.5",
    provider: "Z.ai",
    contextWindow: 131072,
    maxOutputTokens: 98304,
    description: "GLM-4.5 model.",
  },

  // OpenAI open weights (also hosted on Cerebras, Groq, etc.)
  "gpt-oss-120b": {
    name: "gpt-oss-120b",
    displayName: "gpt-oss-120b",
    provider: "OpenAI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Most powerful OpenAI open-weight model.",
  },
  "gpt-oss-20b": {
    name: "gpt-oss-20b",
    displayName: "gpt-oss-20b",
    provider: "OpenAI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Medium-sized OpenAI open-weight model.",
  },

  // Mistral
  // unverified
  "mistral-large-4": {
    name: "mistral-large-4",
    displayName: "Mistral Large 4",
    provider: "Mistral AI",
    contextWindow: 524288,
    maxOutputTokens: 524288,
    description: "Next-generation Mistral flagship.",
  },
  "mistral-large-2512": {
    name: "mistral-large-2512",
    displayName: "Mistral Large 3",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "675B open-weight flagship.",
  },
  // unverified
  "mistral-large-latest": {
    name: "mistral-large-latest",
    displayName: "Mistral Large Latest",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Alias for the latest Mistral Large.",
  },
  "mistral-large-2411": {
    name: "mistral-large-2411",
    displayName: "Mistral Large 2.1",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Previous Mistral Large.",
  },
  // unverified
  "mistral-large-2407": {
    name: "mistral-large-2407",
    displayName: "Mistral Large 2",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Mistral Large 2.",
  },
  "mistral-medium-2604": {
    name: "mistral-medium-2604",
    displayName: "Mistral Medium 3.5",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Frontier-class agentic and coding model.",
  },
  // unverified
  "mistral-medium-latest": {
    name: "mistral-medium-latest",
    displayName: "Mistral Medium Latest",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Alias for the latest Mistral Medium.",
  },
  "mistral-medium-2508": {
    name: "mistral-medium-2508",
    displayName: "Mistral Medium 3.1",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Mistral Medium 3.1.",
  },
  "mistral-medium-2505": {
    name: "mistral-medium-2505",
    displayName: "Mistral Medium 3",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Mistral Medium 3.",
  },
  "mistral-small-2603": {
    name: "mistral-small-2603",
    displayName: "Mistral Small 4",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Open-weight multimodal small model.",
  },
  // unverified
  "mistral-small-latest": {
    name: "mistral-small-latest",
    displayName: "Mistral Small Latest",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Alias for the latest Mistral Small.",
  },
  "mistral-small-2506": {
    name: "mistral-small-2506",
    displayName: "Mistral Small 3.2",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Mistral Small 3.2.",
  },
  // unverified
  "mistral-small-2503": {
    name: "mistral-small-2503",
    displayName: "Mistral Small 3.1",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Mistral Small 3.1.",
  },
  "mistral-small-2501": {
    name: "mistral-small-2501",
    displayName: "Mistral Small 3",
    provider: "Mistral AI",
    contextWindow: 32768,
    maxOutputTokens: 32768,
    description: "Mistral Small 3.",
  },
  "codestral-2508": {
    name: "codestral-2508",
    displayName: "Codestral 25.08",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Code-specialized model.",
  },
  // unverified
  "codestral-latest": {
    name: "codestral-latest",
    displayName: "Codestral Latest",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Alias for the latest Codestral.",
  },
  "devstral-2512": {
    name: "devstral-2512",
    displayName: "Devstral 2",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "123B agentic coding model.",
  },
  "labs-devstral-small-2512": {
    name: "labs-devstral-small-2512",
    displayName: "Devstral Small 2",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Small agentic coding model.",
  },
  "devstral-medium-2507": {
    name: "devstral-medium-2507",
    displayName: "Devstral Medium",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Devstral Medium 1.0.",
  },
  "devstral-small-2507": {
    name: "devstral-small-2507",
    displayName: "Devstral Small 1.1",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Devstral Small 1.1.",
  },
  "devstral-small-2505": {
    name: "devstral-small-2505",
    displayName: "Devstral Small 1.0",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Devstral Small 1.0.",
  },
  // unverified
  "magistral-medium-latest": {
    name: "magistral-medium-latest",
    displayName: "Magistral Medium Latest",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Reasoning model.",
  },
  // unverified
  "magistral-medium-2509": {
    name: "magistral-medium-2509",
    displayName: "Magistral Medium 1.2",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Reasoning model.",
  },
  // unverified
  "magistral-small-2509": {
    name: "magistral-small-2509",
    displayName: "Magistral Small 1.2",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Reasoning model.",
  },
  "ministral-14b-2512": {
    name: "ministral-14b-2512",
    displayName: "Ministral 3 14B",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Edge model.",
  },
  "ministral-8b-2512": {
    name: "ministral-8b-2512",
    displayName: "Ministral 3 8B",
    provider: "Mistral AI",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Edge model.",
  },
  "ministral-3b-2512": {
    name: "ministral-3b-2512",
    displayName: "Ministral 3 3B",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Edge model.",
  },
  // unverified
  "ministral-8b-2410": {
    name: "ministral-8b-2410",
    displayName: "Ministral 8B",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Previous edge model.",
  },
  // unverified
  "ministral-3b-2410": {
    name: "ministral-3b-2410",
    displayName: "Ministral 3B",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Previous edge model.",
  },
  "pixtral-large-2411": {
    name: "pixtral-large-2411",
    displayName: "Pixtral Large",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Large vision model.",
  },
  // unverified
  "pixtral-12b": {
    name: "pixtral-12b",
    displayName: "Pixtral 12B",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Vision model.",
  },
  // unverified
  "mistral-nemo": {
    name: "mistral-nemo",
    displayName: "Mistral NeMo",
    provider: "Mistral AI",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "12B open-weight model.",
  },
  // unverified
  "open-mixtral-8x22b": {
    name: "open-mixtral-8x22b",
    displayName: "Mixtral 8x22B",
    provider: "Mistral AI",
    contextWindow: 65536,
    maxOutputTokens: 65536,
    description: "Open-weight MoE model.",
  },
  // unverified
  "open-mixtral-8x7b": {
    name: "open-mixtral-8x7b",
    displayName: "Mixtral 8x7B",
    provider: "Mistral AI",
    contextWindow: 32768,
    maxOutputTokens: 32768,
    description: "Open-weight MoE model.",
  },
  // unverified
  "open-mistral-7b": {
    name: "open-mistral-7b",
    displayName: "Mistral 7B",
    provider: "Mistral AI",
    contextWindow: 32768,
    maxOutputTokens: 32768,
    description: "Original open-weight model.",
  },

  // Qwen (limits recalled, not re-checked)
  // unverified
  "qwen3-max": {
    name: "qwen3-max",
    displayName: "Qwen3 Max",
    provider: "Alibaba",
    contextWindow: 262144,
    maxOutputTokens: 65536,
    description: "Alibaba flagship API model.",
  },
  // unverified
  "qwen3-coder-480b-a35b-instruct": {
    name: "qwen3-coder-480b-a35b-instruct",
    displayName: "Qwen3 Coder 480B A35B",
    provider: "Alibaba",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Large coding model.",
  },
  // unverified
  "qwen3-coder-30b-a3b-instruct": {
    name: "qwen3-coder-30b-a3b-instruct",
    displayName: "Qwen3 Coder 30B A3B",
    provider: "Alibaba",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Small coding model.",
  },
  // unverified
  "qwen3-235b-a22b-instruct-2507": {
    name: "qwen3-235b-a22b-instruct-2507",
    displayName: "Qwen3 235B A22B Instruct 2507",
    provider: "Alibaba",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Large non-reasoning MoE model.",
  },
  // unverified
  "qwen-3-235b-a22b-instruct-2507": {
    name: "qwen-3-235b-a22b-instruct-2507",
    displayName: "Qwen3 235B A22B Instruct 2507 (Cerebras ID)",
    provider: "Alibaba",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Cerebras hosts it with lower limits.",
  },
  // unverified
  "qwen3-235b-a22b-thinking-2507": {
    name: "qwen3-235b-a22b-thinking-2507",
    displayName: "Qwen3 235B A22B Thinking 2507",
    provider: "Alibaba",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Large reasoning MoE model.",
  },
  // unverified
  "qwen3-32b": {
    name: "qwen3-32b",
    displayName: "Qwen3 32B",
    provider: "Alibaba",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Dense Qwen3 model (32K native, 131K with YaRN).",
  },
  // unverified
  "qwen-3-32b": {
    name: "qwen-3-32b",
    displayName: "Qwen3 32B (Cerebras ID)",
    provider: "Alibaba",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Cerebras-hosted Qwen3 32B.",
  },
  // unverified
  "qwen3-30b-a3b": {
    name: "qwen3-30b-a3b",
    displayName: "Qwen3 30B A3B",
    provider: "Alibaba",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Small MoE Qwen3 model.",
  },
  // unverified
  "qwen3-8b": {
    name: "qwen3-8b",
    displayName: "Qwen3 8B",
    provider: "Alibaba",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Small dense Qwen3 model.",
  },
  // unverified
  "qwq-32b": {
    name: "qwq-32b",
    displayName: "QwQ 32B",
    provider: "Alibaba",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Qwen reasoning model.",
  },
  // unverified
  "qwen2.5-72b": {
    name: "qwen2.5-72b",
    displayName: "Qwen2.5 72B Instruct",
    provider: "Alibaba",
    contextWindow: 131072,
    maxOutputTokens: 8192,
    description: "Previous-generation Qwen.",
  },

  // Llama (limits recalled, not re-checked)
  // unverified
  "llama-4-maverick": {
    name: "llama-4-maverick",
    displayName: "Llama 4 Maverick",
    provider: "Meta",
    contextWindow: 1048576,
    maxOutputTokens: 1048576,
    description: "Multimodal MoE model.",
  },
  // unverified
  "llama-4-scout": {
    name: "llama-4-scout",
    displayName: "Llama 4 Scout",
    provider: "Meta",
    contextWindow: 10485760,
    maxOutputTokens: 10485760,
    description: "10M native context; hosts often cap at 1M.",
  },
  // unverified
  "llama-3.3-70b": {
    name: "llama-3.3-70b",
    displayName: "Llama 3.3 70B",
    provider: "Meta",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Llama 3.3 70B Instruct.",
  },
  // unverified
  "llama3.3-70b": {
    name: "llama3.3-70b",
    displayName: "Llama 3.3 70B (alias)",
    provider: "Meta",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Alias spelling used by Ollama and Cerebras.",
  },
  // unverified
  "llama-3.1-405b": {
    name: "llama-3.1-405b",
    displayName: "Llama 3.1 405B",
    provider: "Meta",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Llama 3.1 405B Instruct.",
  },
  // unverified
  "llama-3.1-70b": {
    name: "llama-3.1-70b",
    displayName: "Llama 3.1 70B",
    provider: "Meta",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Llama 3.1 70B Instruct.",
  },
  // unverified
  "llama-3.1-8b": {
    name: "llama-3.1-8b",
    displayName: "Llama 3.1 8B",
    provider: "Meta",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Llama 3.1 8B Instruct.",
  },
  // unverified
  "llama3.1-8b": {
    name: "llama3.1-8b",
    displayName: "Llama 3.1 8B (alias)",
    provider: "Meta",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Alias spelling used by Ollama and Cerebras (Cerebras caps it lower).",
  },
  // unverified
  "llama3.1-70b": {
    name: "llama3.1-70b",
    displayName: "Llama 3.1 70B (alias)",
    provider: "Meta",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Alias spelling used by Ollama.",
  },
};

// Unlisted models: first matching rule wins. Tested against the lowercased name with punctuation as "-".
const FAMILY_FALLBACKS: [RegExp, number, number][] = [
  [/deepseek-(v4|chat|reasoner)/, 1000000, 384000],
  [/deepseek/, 131072, 65536],
  [/kimi-k3/, 1048576, 131072],
  [/kimi/, 262144, 262144],
  [/minimax-m3/, 1000000, 131072],
  [/minimax/, 204800, 131072],
  [/sonar-pro/, 200000, 8000],
  [/sonar/, 128000, 128000],
  [/glm-(5-3|[6-9])/, 1048576, 131072],
  [/glm-(5|4-[67])/, 204800, 131072],
  [/glm-4-5/, 131072, 98304],
  [/gpt-oss/, 131072, 131072],
  [/llama-?4-scout/, 10485760, 10485760],
  [/llama-?4/, 1048576, 1048576],
  [/llama/, 131072, 131072],
  [/qwen-?3/, 131072, 131072],
  [/qwen|qwq/, 131072, 8192],
  [/mistral|ministral|codestral|devstral|magistral|pixtral|mixtral/, 131072, 131072],
];

// Normalised alias -> model. Pass 0: keys, names, display names. Pass 1: display names without "(...)".
const MODEL_INDEX = new Map<string, OpenSourceModelInfo>();
for (const pass of [0, 1]) {
  for (const [key, info] of Object.entries(OPEN_SOURCE_MODELS_CONTEXT_WINDOW)) {
    const aliases =
      pass === 0 ? [key, info.name, info.displayName] : [info.displayName.replace(/\([^)]*\)/g, "")];
    for (const alias of aliases) {
      const id = alias
        .toLowerCase()
        .replace(/(\d)\.(\d)/g, "$1 $2")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
      if (id && !MODEL_INDEX.has(id)) MODEL_INDEX.set(id, info);
    }
  }
}
const INDEX_KEYS_LONGEST_FIRST = [...MODEL_INDEX.keys()].sort((a, b) => b.length - a.length);

export function isOpenSourceModel(modelName: string): boolean {
  const id = modelName.trim().split("/").pop() ?? "";
  return /^(deepseek|kimi|moonshot|minimax|sonar|glm|zai-glm|gpt-oss|mistral|ministral|codestral|devstral|magistral|pixtral|open-mistral|open-mixtral|mixtral|qwen|qwq|llama)/i.test(
    id,
  );
}

export function getOpenSourceModelInfo(modelName: string): OpenSourceModelInfo | undefined {
  // "meta-llama/Llama-3.3-70B-Instruct" -> "llama 3 3 70b instruct"; "llama3.1:8b" -> "llama3 1 8b"
  const id = (modelName.toLowerCase().trim().split("/").pop() ?? "")
    .replace(/(\d)\.(\d)/g, "$1 $2")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!id) return undefined;

  const exact = MODEL_INDEX.get(id);
  if (exact) return exact;

  // Dated / packaging suffixes only, so "kimi-k2.9" never resolves to a different K2 model
  const key = INDEX_KEYS_LONGEST_FIRST.find(
    (k) =>
      id.startsWith(`${k} `) &&
      /^(\d{4}|latest|preview|instruct|it|chat|base|thinking|fp8|fp4|awq|gguf|free|turbo)(\s|$)/.test(
        id.slice(k.length + 1),
      ),
  );
  return key ? MODEL_INDEX.get(key) : undefined;
}

export function getOpenSourceModelContextWindow(modelName: string): number {
  const info = getOpenSourceModelInfo(modelName);
  if (info) return info.contextWindow;

  const slug = modelName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return (
    FAMILY_FALLBACKS.find(([re]) => re.test(slug))?.[1] ?? DEFAULT_OPEN_SOURCE_CONTEXT_WINDOW
  );
}

export function getOpenSourceModelMaxOutputTokens(modelName: string): number {
  const info = getOpenSourceModelInfo(modelName);
  if (info) return info.maxOutputTokens;

  const slug = modelName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return (
    FAMILY_FALLBACKS.find(([re]) => re.test(slug))?.[2] ?? DEFAULT_OPEN_SOURCE_MAX_OUTPUT_TOKENS
  );
}
