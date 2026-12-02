export interface GoogleModelInfo {
  name: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  description: string;
}

export const DEFAULT_GOOGLE_CONTEXT_WINDOW = 32760;
export const DEFAULT_GOOGLE_MAX_OUTPUT_TOKENS = 8192;

export const GOOGLE_MODELS_CONTEXT_WINDOW: Record<string, GoogleModelInfo> = {
  // Gemini 3.x text/multimodal models
  "gemini-3.8-flash": {
    name: "gemini-3.8-flash",
    displayName: "Gemini 3.8 Flash",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description:
      "Most intelligent Flash model, built for long-horizon software engineering and autonomous agents.",
  },
  "gemini-3.7-flash": {
    name: "gemini-3.7-flash",
    displayName: "Gemini 3.7 Flash",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description:
      "Previous-generation Flash model for complex coding and reliable multi-step agentic workflows.",
  },
  "gemini-3.6-flash": {
    name: "gemini-3.6-flash",
    displayName: "Gemini 3.6 Flash",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Previous-generation Flash model balancing speed and multimodal capability.",
  },
  "gemini-3.5-flash": {
    name: "gemini-3.5-flash",
    displayName: "Gemini 3.5 Flash",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Legacy Flash model for routine, high-throughput workloads.",
  },
  "gemini-3.5-flash-lite": {
    name: "gemini-3.5-flash-lite",
    displayName: "Gemini 3.5 Flash-Lite",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Fastest and most cost-effective 3.5 model for high-throughput execution.",
  },
  "gemini-3.1-flash-lite": {
    name: "gemini-3.1-flash-lite",
    displayName: "Gemini 3.1 Flash-Lite",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Frontier-class performance at a fraction of the cost.",
  },
  "gemini-3.1-pro-preview": {
    name: "gemini-3.1-pro-preview",
    displayName: "Gemini 3.1 Pro (Preview)",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Advanced reasoning and agentic coding model.",
  },
  "gemini-3.1-pro-preview-customtools": {
    name: "gemini-3.1-pro-preview-customtools",
    displayName: "Gemini 3.1 Pro Custom Tools (Preview)",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "3.1 Pro endpoint tuned to prioritize custom tools alongside bash.",
  },
  "gemini-3-flash-preview": {
    name: "gemini-3-flash-preview",
    displayName: "Gemini 3 Flash (Preview)",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Frontier-class performance rivaling larger models at a fraction of the cost.",
  },

  // Live API (real-time audio/video)
  "gemini-3.8-live": {
    name: "gemini-3.8-live",
    displayName: "Gemini 3.8 Live",
    contextWindow: 131072,
    maxOutputTokens: 65536,
    description: "Default Live API model for low-latency voice agents without reasoning delays.",
  },
  "gemini-3.8-live-extended-thinking": {
    name: "gemini-3.8-live-extended-thinking",
    displayName: "Gemini 3.8 Live Extended Thinking",
    contextWindow: 131072,
    maxOutputTokens: 65536,
    description: "High-reasoning Live API model with background reasoning during voice sessions.",
  },
  "gemini-3.1-flash-live-preview": {
    name: "gemini-3.1-flash-live-preview",
    displayName: "Gemini 3.1 Flash Live (Preview, Legacy)",
    contextWindow: 131072,
    maxOutputTokens: 65536,
    description: "Legacy Live API preview; Google recommends migrating to Gemini 3.8 Live.",
  },
  "gemini-3.5-live-translate-preview": {
    name: "gemini-3.5-live-translate-preview",
    displayName: "Gemini 3.5 Live Translate (Preview)",
    contextWindow: 131072,
    maxOutputTokens: 65536,
    description: "Real-time speech-to-speech translation across 70+ languages.",
  },
  // unverified
  "gemini-2.5-flash-native-audio-preview-12-2025": {
    name: "gemini-2.5-flash-native-audio-preview-12-2025",
    displayName: "Gemini 2.5 Flash Live (Native Audio)",
    contextWindow: 131072,
    maxOutputTokens: 8192,
    description: "Legacy native-audio Live API model for real-time voice and video agents.",
  },

  // Multimodal generation & specialized
  // limits from Google Cloud page; aggregators list 1M/66K
  "gemini-omni-1.1-flash": {
    name: "gemini-omni-1.1-flash",
    displayName: "Gemini Omni 1.1 Flash",
    contextWindow: 131072,
    maxOutputTokens: 57920,
    description:
      "Fast video generation, editing, keyframe interpolation, and extension with native audio.",
  },
  "gemini-robotics-er-2-preview": {
    name: "gemini-robotics-er-2-preview",
    displayName: "Gemini Robotics ER 2 (Preview)",
    contextWindow: 131072,
    maxOutputTokens: 65536,
    description:
      "Embodied reasoning model for spatial reasoning, video understanding, and tool orchestration.",
  },

  // Image generation (Nano Banana)
  "gemini-3-pro-image": {
    name: "gemini-3-pro-image",
    displayName: "Nano Banana Pro",
    contextWindow: 65536,
    maxOutputTokens: 32768,
    description: "Professional image generation and editing with a reasoning core.",
  },
  "gemini-3.1-flash-image": {
    name: "gemini-3.1-flash-image",
    displayName: "Nano Banana 2",
    contextWindow: 131072,
    maxOutputTokens: 32768,
    description: "High-efficiency image generation and editing for high-volume use.",
  },
  "gemini-3.1-flash-lite-image": {
    name: "gemini-3.1-flash-lite-image",
    displayName: "Nano Banana 2 Lite",
    contextWindow: 65536,
    maxOutputTokens: 4096,
    description: "Ultra-low latency, cost-effective image generation and editing.",
  },
  "gemini-2.5-flash-image": {
    name: "gemini-2.5-flash-image",
    displayName: "Nano Banana",
    contextWindow: 32768,
    maxOutputTokens: 8192,
    description: "Native image generation and editing for fast, creative workflows.",
  },

  // Text-to-speech
  "gemini-3.8-flash-tts": {
    name: "gemini-3.8-flash-tts",
    displayName: "Gemini 3.8 Flash TTS",
    contextWindow: 8192,
    maxOutputTokens: 16384,
    description: "Flagship text-to-speech with expressive voices and voice design/replication.",
  },
  "gemini-3.8-flash-lite-tts": {
    name: "gemini-3.8-flash-lite-tts",
    displayName: "Gemini 3.8 Flash-Lite TTS",
    contextWindow: 8192,
    maxOutputTokens: 16384,
    description: "Fast, cost-efficient text-to-speech for high-volume production.",
  },
  "gemini-3.1-flash-tts-preview": {
    name: "gemini-3.1-flash-tts-preview",
    displayName: "Gemini 3.1 Flash TTS (Preview, Legacy)",
    contextWindow: 8192,
    maxOutputTokens: 16384,
    description: "Legacy TTS preview; Google recommends migrating to 3.8 Flash TTS.",
  },
  // unverified
  "gemini-2.5-flash-preview-tts": {
    name: "gemini-2.5-flash-preview-tts",
    displayName: "Gemini 2.5 Flash TTS",
    contextWindow: 8192,
    maxOutputTokens: 16384,
    description: "Controllable text-to-speech with fine control over style and pacing.",
  },
  "gemini-2.5-pro-preview-tts": {
    name: "gemini-2.5-pro-preview-tts",
    displayName: "Gemini 2.5 Pro TTS",
    contextWindow: 8192,
    maxOutputTokens: 16384,
    description: "High-fidelity speech synthesis for podcasts and audiobooks.",
  },

  // Gemini 2.5 (legacy; new access limited to existing users)
  "gemini-2.5-pro": {
    name: "gemini-2.5-pro",
    displayName: "Gemini 2.5 Pro",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Previous-generation advanced reasoning model.",
  },
  "gemini-2.5-flash": {
    name: "gemini-2.5-flash",
    displayName: "Gemini 2.5 Flash",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Price-performance model for low-latency, high-volume reasoning tasks.",
  },
  "gemini-2.5-flash-lite": {
    name: "gemini-2.5-flash-lite",
    displayName: "Gemini 2.5 Flash-Lite",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Fastest and most budget-friendly model in the 2.5 family.",
  },

  // Embeddings
  "gemini-embedding-2": {
    name: "gemini-embedding-2",
    displayName: "Gemini Embedding 2",
    contextWindow: 8192,
    maxOutputTokens: 0,
    description:
      "Multimodal embedding model (text, image, video, audio, PDF); 3072-dim default output.",
  },
  "gemini-embedding-2-preview": {
    name: "gemini-embedding-2-preview",
    displayName: "Gemini Embedding 2 (Preview)",
    contextWindow: 8192,
    maxOutputTokens: 0,
    description: "Preview alias of Gemini Embedding 2.",
  },
  "gemini-embedding-001": {
    name: "gemini-embedding-001",
    displayName: "Gemini Embedding 001",
    contextWindow: 2048,
    maxOutputTokens: 0,
    description: "Text embedding model for semantic search, classification, and RAG.",
  },
  // unverified
  "embeddinggemma-300m": {
    name: "embeddinggemma-300m",
    displayName: "EmbeddingGemma 300M",
    contextWindow: 2048,
    maxOutputTokens: 0,
    description: "Open-weight on-device text embedding model.",
  },

  // Gemma 4 (open weights, Apache 2.0)
  "gemma-4-31b-it": {
    name: "gemma-4-31b-it",
    displayName: "Gemma 4 31B",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Dense flagship Gemma 4 model; text and image input, thinking mode.",
  },
  "gemma-4-26b-a4b-it": {
    name: "gemma-4-26b-a4b-it",
    displayName: "Gemma 4 26B A4B (MoE)",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Mixture-of-Experts Gemma 4 with ~4B active parameters; text and image input.",
  },
  // unverified
  "gemma-4-12b-it": {
    name: "gemma-4-12b-it",
    displayName: "Gemma 4 12B Unified",
    contextWindow: 262144,
    maxOutputTokens: 262144,
    description: "Encoder-free multimodal Gemma 4 model; text, image, and audio input.",
  },
  "gemma-4-e4b-it": {
    name: "gemma-4-e4b-it",
    displayName: "Gemma 4 E4B",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Edge-optimized Gemma 4 (~4.5B effective params); text, image, and audio input.",
  },
  "gemma-4-e2b-it": {
    name: "gemma-4-e2b-it",
    displayName: "Gemma 4 E2B",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description:
      "Smallest Gemma 4 (~2.3B effective params) for mobile and browser; audio input supported.",
  },

  // Gemma 3 / 3n / 2 (open weights; limits from Gemma model cards, recalled, not re-checked)
  "gemma-3-27b-it": {
    name: "gemma-3-27b-it",
    displayName: "Gemma 3 27B",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Largest Gemma 3 model; text and image input.",
  },
  "gemma-3-12b-it": {
    name: "gemma-3-12b-it",
    displayName: "Gemma 3 12B",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Mid-size Gemma 3 model; text and image input.",
  },
  "gemma-3-4b-it": {
    name: "gemma-3-4b-it",
    displayName: "Gemma 3 4B",
    contextWindow: 131072,
    maxOutputTokens: 131072,
    description: "Small Gemma 3 model; text and image input.",
  },
  "gemma-3-1b-it": {
    name: "gemma-3-1b-it",
    displayName: "Gemma 3 1B",
    contextWindow: 32768,
    maxOutputTokens: 32768,
    description: "Text-only Gemma 3 model for on-device use.",
  },
  "gemma-3-270m-it": {
    name: "gemma-3-270m-it",
    displayName: "Gemma 3 270M",
    contextWindow: 32768,
    maxOutputTokens: 32768,
    description: "Compact text-only Gemma 3 model for fine-tuning and edge use.",
  },
  "gemma-3n-e4b-it": {
    name: "gemma-3n-e4b-it",
    displayName: "Gemma 3n E4B",
    contextWindow: 32768,
    maxOutputTokens: 32768,
    description: "On-device multimodal Gemma 3n model (text, image, audio, video input).",
  },
  "gemma-3n-e2b-it": {
    name: "gemma-3n-e2b-it",
    displayName: "Gemma 3n E2B",
    contextWindow: 32768,
    maxOutputTokens: 32768,
    description: "Smaller on-device multimodal Gemma 3n model.",
  },
  "gemma-2-27b-it": {
    name: "gemma-2-27b-it",
    displayName: "Gemma 2 27B",
    contextWindow: 8192,
    maxOutputTokens: 8192,
    description: "Legacy text-only Gemma 2 model.",
  },
  "gemma-2-9b-it": {
    name: "gemma-2-9b-it",
    displayName: "Gemma 2 9B",
    contextWindow: 8192,
    maxOutputTokens: 8192,
    description: "Legacy text-only Gemma 2 model.",
  },
  "gemma-2-2b-it": {
    name: "gemma-2-2b-it",
    displayName: "Gemma 2 2B",
    contextWindow: 8192,
    maxOutputTokens: 8192,
    description: "Legacy small text-only Gemma 2 model.",
  },

  // Gemini 2.5 dated previews (retired)
  "gemini-2.5-pro-preview-05-06": {
    name: "gemini-2.5-pro-preview-05-06",
    displayName: "Gemini 2.5 Pro (Preview 05-06)",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Most capable model with advanced reasoning capabilities.",
  },
  "gemini-2.5-pro-preview-06-05": {
    name: "gemini-2.5-pro-preview-06-05",
    displayName: "Gemini 2.5 Pro (Preview 06-05)",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Updated capable model with advanced reasoning capabilities.",
  },
  "gemini-2.5-flash-preview-04-17": {
    name: "gemini-2.5-flash-preview-04-17",
    displayName: "Gemini 2.5 Flash (Preview 04-17)",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Fast and highly efficient model for high-frequency tasks.",
  },
  "gemini-2.5-flash-preview-05-20": {
    name: "gemini-2.5-flash-preview-05-20",
    displayName: "Gemini 2.5 Flash (Preview 05-20)",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Fast and highly efficient model for high-frequency tasks.",
  },

  // Gemini 2.0 (retired)
  "gemini-2.0-pro-exp-02-05": {
    name: "gemini-2.0-pro-exp-02-05",
    displayName: "Gemini 2.0 Pro Experimental",
    contextWindow: 2097152,
    maxOutputTokens: 8192,
    description: "Experimental highly capable reasoning model.",
  },
  "gemini-2.0-flash": {
    name: "gemini-2.0-flash",
    displayName: "Gemini 2.0 Flash",
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    description: "Next generation standard flash model.",
  },
  "gemini-2.0-flash-001": {
    name: "gemini-2.0-flash-001",
    displayName: "Gemini 2.0 Flash 001",
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    description: "Next generation standard flash model.",
  },
  "gemini-2.0-flash-exp": {
    name: "gemini-2.0-flash-exp",
    displayName: "Gemini 2.0 Flash Experimental",
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    description: "Experimental iteration of the Flash model.",
  },
  "gemini-2.0-flash-lite": {
    name: "gemini-2.0-flash-lite",
    displayName: "Gemini 2.0 Flash Lite",
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    description: "Lightweight, ultra-fast model.",
  },
  "gemini-2.0-flash-lite-001": {
    name: "gemini-2.0-flash-lite-001",
    displayName: "Gemini 2.0 Flash Lite 001",
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    description: "Lightweight, ultra-fast model.",
  },
  "gemini-2.0-flash-thinking-exp-01-21": {
    name: "gemini-2.0-flash-thinking-exp-01-21",
    displayName: "Gemini 2.0 Flash Thinking",
    contextWindow: 1048576,
    maxOutputTokens: 65536,
    description: "Specialized model utilizing multi-step reasoning capabilities.",
  },

  // Gemini 1.5 (retired)
  "gemini-1.5-pro": {
    name: "gemini-1.5-pro",
    displayName: "Gemini 1.5 Pro",
    contextWindow: 2097152,
    maxOutputTokens: 8192,
    description: "High quality model with up to 2M token context window.",
  },
  "gemini-1.5-pro-001": {
    name: "gemini-1.5-pro-001",
    displayName: "Gemini 1.5 Pro 001",
    contextWindow: 2097152,
    maxOutputTokens: 8192,
    description: "High quality model with up to 2M token context window.",
  },
  "gemini-1.5-pro-002": {
    name: "gemini-1.5-pro-002",
    displayName: "Gemini 1.5 Pro 002",
    contextWindow: 2097152,
    maxOutputTokens: 8192,
    description: "Refined 1.5 Pro model improving complex reasoning.",
  },
  "gemini-1.5-flash": {
    name: "gemini-1.5-flash",
    displayName: "Gemini 1.5 Flash",
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    description: "Fast and efficient model with 1M context.",
  },
  "gemini-1.5-flash-001": {
    name: "gemini-1.5-flash-001",
    displayName: "Gemini 1.5 Flash 001",
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    description: "Fast and efficient model with 1M context.",
  },
  "gemini-1.5-flash-002": {
    name: "gemini-1.5-flash-002",
    displayName: "Gemini 1.5 Flash 002",
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    description: "Refined fast model.",
  },
  "gemini-1.5-flash-8b": {
    name: "gemini-1.5-flash-8b",
    displayName: "Gemini 1.5 Flash 8B",
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    description: "Dense 8 billion parameter flash model for rapid execution.",
  },
  "gemini-1.5-flash-8b-001": {
    name: "gemini-1.5-flash-8b-001",
    displayName: "Gemini 1.5 Flash 8B 001",
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    description: "Dense 8 billion parameter flash model for rapid execution.",
  },

  // Gemini 1.0 (retired)
  "gemini-1.0-pro": {
    name: "gemini-1.0-pro",
    displayName: "Gemini 1.0 Pro",
    contextWindow: 32768,
    maxOutputTokens: 8192,
    description: "First generation text and multimodal reasoning model.",
  },
  "gemini-1.0-pro-001": {
    name: "gemini-1.0-pro-001",
    displayName: "Gemini 1.0 Pro 001",
    contextWindow: 32768,
    maxOutputTokens: 8192,
    description: "First generation Gemini Pro.",
  },
  "gemini-1.0-pro-002": {
    name: "gemini-1.0-pro-002",
    displayName: "Gemini 1.0 Pro 002",
    contextWindow: 32768,
    maxOutputTokens: 8192,
    description: "First generation Gemini Pro.",
  },
  "gemini-1.0-pro-vision-latest": {
    name: "gemini-1.0-pro-vision-latest",
    displayName: "Gemini 1.0 Pro Vision",
    contextWindow: 16384,
    maxOutputTokens: 2048,
    description: "Legacy multimodal image/video understanding model.",
  },
  "gemini-1.0-ultra": {
    name: "gemini-1.0-ultra",
    displayName: "Gemini 1.0 Ultra",
    contextWindow: 32768,
    maxOutputTokens: 8192,
    description: "Most capable first-generation large model.",
  },

  // Specialized
  aqa: {
    name: "aqa",
    displayName: "Attributed Question Answering",
    contextWindow: 7168,
    maxOutputTokens: 1024,
    description: "Specialized model for groundable question answering over documents.",
  },

  // PaLM 2 / Bison (retired)
  "text-bison": {
    name: "text-bison",
    displayName: "Text Bison",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Text generation model.",
  },
  "text-bison-001": {
    name: "text-bison-001",
    displayName: "Text Bison 001",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Text generation model.",
  },
  "text-bison-002": {
    name: "text-bison-002",
    displayName: "Text Bison 002",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Text generation model.",
  },
  "text-bison-32k": {
    name: "text-bison-32k",
    displayName: "Text Bison 32k",
    contextWindow: 32000,
    maxOutputTokens: 8192,
    description: "Text generation model with expanded context.",
  },
  "chat-bison": {
    name: "chat-bison",
    displayName: "Chat Bison",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Chat model.",
  },
  "chat-bison-001": {
    name: "chat-bison-001",
    displayName: "Chat Bison 001",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Chat model.",
  },
  "chat-bison-002": {
    name: "chat-bison-002",
    displayName: "Chat Bison 002",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Chat model.",
  },
  "chat-bison-32k": {
    name: "chat-bison-32k",
    displayName: "Chat Bison 32k",
    contextWindow: 32000,
    maxOutputTokens: 8192,
    description: "Chat model with expanded context.",
  },
  "code-bison": {
    name: "code-bison",
    displayName: "Code Bison",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Code generation model.",
  },
  "code-bison-001": {
    name: "code-bison-001",
    displayName: "Code Bison 001",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Code generation model.",
  },
  "code-bison-002": {
    name: "code-bison-002",
    displayName: "Code Bison 002",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Code generation model.",
  },
  "code-bison-32k": {
    name: "code-bison-32k",
    displayName: "Code Bison 32k",
    contextWindow: 32000,
    maxOutputTokens: 8192,
    description: "Code generation model with expanded context.",
  },
  "codechat-bison": {
    name: "codechat-bison",
    displayName: "Code Chat Bison",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Code chat model.",
  },
  "codechat-bison-001": {
    name: "codechat-bison-001",
    displayName: "Code Chat Bison 001",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Code chat model.",
  },
  "codechat-bison-002": {
    name: "codechat-bison-002",
    displayName: "Code Chat Bison 002",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    description: "Code chat model.",
  },
  "codechat-bison-32k": {
    name: "codechat-bison-32k",
    displayName: "Code Chat Bison 32k",
    contextWindow: 32000,
    maxOutputTokens: 8192,
    description: "Code chat model with expanded context.",
  },

  // Code completion (retired)
  "code-gecko": {
    name: "code-gecko",
    displayName: "Code Gecko",
    contextWindow: 6400,
    maxOutputTokens: 2048,
    description: "Lightweight code completion model.",
  },
  "code-gecko-001": {
    name: "code-gecko-001",
    displayName: "Code Gecko 001",
    contextWindow: 6400,
    maxOutputTokens: 2048,
    description: "Lightweight code completion model.",
  },
  "code-gecko-002": {
    name: "code-gecko-002",
    displayName: "Code Gecko 002",
    contextWindow: 6400,
    maxOutputTokens: 1024,
    description: "Lightweight code completion model.",
  },
  "code-gecko-003": {
    name: "code-gecko-003",
    displayName: "Code Gecko 003",
    contextWindow: 6400,
    maxOutputTokens: 2048,
    description: "Lightweight code completion model.",
  },

  // Legacy embeddings
  "text-embedding-005": {
    name: "text-embedding-005",
    displayName: "Text Embedding 005",
    contextWindow: 2048,
    maxOutputTokens: 0,
    description: "Latest generation text embedding model.",
  },
  "text-embedding-004": {
    name: "text-embedding-004",
    displayName: "Text Embedding 004",
    contextWindow: 2048,
    maxOutputTokens: 0,
    description: "Standard text embedding model.",
  },
  "embedding-001": {
    name: "embedding-001",
    displayName: "Embedding 001",
    contextWindow: 2048,
    maxOutputTokens: 0,
    description: "Legacy text embedding model.",
  },
  "multimodalembedding@001": {
    name: "multimodalembedding@001",
    displayName: "Multimodal Embedding 001",
    contextWindow: 2048,
    maxOutputTokens: 0,
    description: "Embedding model capable of processing text, images, and video.",
  },
  "textembedding-gecko": {
    name: "textembedding-gecko",
    displayName: "Text Embedding Gecko",
    contextWindow: 1024,
    maxOutputTokens: 0,
    description: "Compact efficient text embeddings.",
  },

  // Image and speech (limits are not tokens: prompt words / audio seconds)
  "imagen-3.0-generate-001": {
    name: "imagen-3.0-generate-001",
    displayName: "Imagen 3.0",
    contextWindow: 32,
    maxOutputTokens: 0,
    description: "High fidelity image generation model.",
  },
  "imagen-3.0-fast-generate-001": {
    name: "imagen-3.0-fast-generate-001",
    displayName: "Imagen 3.0 Fast",
    contextWindow: 32,
    maxOutputTokens: 0,
    description: "Fast iteration high fidelity image generation model.",
  },
  chirp: {
    name: "chirp",
    displayName: "Chirp",
    contextWindow: 300,
    maxOutputTokens: 0,
    description: "Universal Speech Model for broad linguistic transcription.",
  },
  "universal-speech-model": {
    name: "universal-speech-model",
    displayName: "Universal Speech Model",
    contextWindow: 300,
    maxOutputTokens: 0,
    description: "Foundational speech recognition and processing.",
  },
};

// Normalised alias -> model. Pass 0: keys, names, display names. Pass 1: display names without "(...)".
const MODEL_INDEX = new Map<string, GoogleModelInfo>();
for (const pass of [0, 1]) {
  for (const [key, info] of Object.entries(GOOGLE_MODELS_CONTEXT_WINDOW)) {
    const aliases =
      pass === 0
        ? [key, info.name, info.displayName]
        : [info.displayName.replace(/\([^)]*\)/g, "")];
    for (const alias of aliases) {
      const id = alias
        .toLowerCase()
        .replace(/[^a-z0-9.]+/g, " ")
        .trim();
      if (id && !MODEL_INDEX.has(id)) MODEL_INDEX.set(id, info);
    }
  }
}
const INDEX_KEYS_LONGEST_FIRST = [...MODEL_INDEX.keys()].sort((a, b) => b.length - a.length);

export function isGoogleModel(modelName: string): boolean {
  const id = modelName.trim().split("/").pop() ?? "";
  return /^(gemini|gemma|embeddinggemma|nano[\s_-]banana|text-bison|chat-bison|code-bison|codechat-bison|code-gecko|text-embedding|textembedding|multimodalembedding|embedding-|imagen-|chirp|universal-speech|aqa$)/i.test(
    id,
  );
}

export function getGoogleModelInfo(modelName: string): GoogleModelInfo | undefined {
  const id = (modelName.toLowerCase().trim().split("/").pop() ?? "")
    .replace(/:.*/s, "")
    .replace(/[^a-z0-9.]+/g, " ")
    .trim();
  if (!id) return undefined;

  const exact = MODEL_INDEX.get(id);
  if (exact) return exact;

  const prefix = INDEX_KEYS_LONGEST_FIRST.find((k) => id.startsWith(`${k} `));
  return prefix ? MODEL_INDEX.get(prefix) : undefined;
}

export function getGoogleModelContextWindow(modelName: string): number {
  const info = getGoogleModelInfo(modelName);
  if (info) return info.contextWindow;

  // Not in the list: fall back by model family
  const id = (modelName.toLowerCase().trim().split("/").pop() ?? "")
    .replace(/:.*/s, "")
    .replace(/[\s_]+/g, "-");

  if (/^gemini-(pro|flash|flash-lite)-latest$/.test(id)) return 1048576;
  if (/(tts|live|image|embedding|transcribe|omni|robotics|nano-banana)/.test(id)) {
    return DEFAULT_GOOGLE_CONTEXT_WINDOW;
  }

  if (/^gemma-4-e[24]b/.test(id)) return 131072;
  if (id.startsWith("gemma-4")) return 262144;
  if (/^gemma-3n|^gemma-3-(270m|1b)/.test(id)) return 32768;
  if (id.startsWith("gemma-3")) return 131072;
  if (id.startsWith("gemma-2")) return 8192;

  const m = id.match(/^gemini-(\d+(?:\.\d+)?)/);
  if (m) {
    const version = parseFloat(m[1] ?? "0");
    if (version >= 2) return 1048576;
    if (version >= 1.5) return id.includes("pro") ? 2097152 : 1048576;
    return 32760;
  }

  if (/^(text|chat|code|codechat)-bison/.test(id)) return 8196;

  return DEFAULT_GOOGLE_CONTEXT_WINDOW;
}

export function getGoogleModelMaxOutputTokens(modelName: string): number {
  const info = getGoogleModelInfo(modelName);
  if (info) return info.maxOutputTokens;

  // Not in the list: fall back by model family
  const id = (modelName.toLowerCase().trim().split("/").pop() ?? "")
    .replace(/:.*/s, "")
    .replace(/[\s_]+/g, "-");

  if (/^gemini-(pro|flash|flash-lite)-latest$/.test(id)) return 65536;
  if (/(tts|live|image|embedding|transcribe|omni|robotics|nano-banana)/.test(id)) {
    return DEFAULT_GOOGLE_MAX_OUTPUT_TOKENS;
  }

  // Gemma output shares the context window
  if (id.startsWith("gemma-")) return getGoogleModelContextWindow(modelName);

  const m = id.match(/^gemini-(\d+(?:\.\d+)?)/);
  if (m) return parseFloat(m[1] ?? "0") >= 2.5 ? 65536 : 8192;

  if (/^(text|chat|code|codechat)-bison/.test(id)) return 2048;

  return DEFAULT_GOOGLE_MAX_OUTPUT_TOKENS;
}
