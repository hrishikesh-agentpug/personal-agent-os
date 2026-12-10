// cli-model-catalog maintenance job tests (WP1 pa-side, 2026-10-26).
//
// The job resolves each configured worker's CURRENT model lineup from two
// evidence classes — a live probe (`opencode models` / `kilo models`) or a
// static dated catalog — and derives `deprecated` ids: anything visible via
// config `values:` or tunables-observed run metadata that is NOT in the live
// set. Output is `~/.pa/model-catalog.json`.
//
// House style: every test runs in a temp PA_HOME (createTempPaHome), the probe
// seam is INJECTED (no real CLI spawn ever runs in tests), and time is the
// fixed fixture clock NOW passed through ctx.now / opts.now — never Date.now().

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { findJob } from '../src/lib/maintenance/registry.js';
import { catalogContentHealth } from '../src/lib/model-catalog.js';
import type { MaintenanceJobContext } from '../src/lib/maintenance/types.js';
import { createTempPaHome, cleanup, createTempConfig } from './helpers.js';

const NOW = new Date('2026-01-07T07:00:00Z').getTime();
const ISO_NOW = new Date(NOW).toISOString();

// Verbatim fixture subsets (plans/.../fixtures, captured 2026-11-28 ~13:15Z).
const KILO_VERBOSE_FIXTURE = String.raw`kilo/~anthropic/claude-haiku-latest
{
  "id": "~anthropic/claude-haiku-latest",
  "providerID": "kilo",
  "name": "Anthropic: Claude Haiku Latest",
  "family": "claude",
  "api": {
    "id": "~anthropic/claude-haiku-latest",
    "url": "https://ai-gateway.kilo.ai/api/v1/",
    "npm": "@kilocode/kilo-gateway"
  },
  "status": "active",
  "headers": {},
  "options": {
    "description": "This model always redirects to the latest model in the Claude Haiku family.\n\nThis alias currently points to Anthropic: Claude Haiku 5.5 (${'`'}anthropic/claude-haiku-5.5${'`'})."
  },
  "cost": {
    "input": 0.09999999999999999,
    "output": 0.5,
    "cache": {
      "read": 0.01,
      "write": 0.125
    }
  },
  "limit": {
    "context": 1000000,
    "output": 128000
  },
  "capabilities": {
    "temperature": false,
    "reasoning": true,
    "attachment": true,
    "toolcall": true,
    "input": {
      "text": true,
      "audio": false,
      "image": true,
      "video": false,
      "pdf": true
    },
    "output": {
      "text": true,
      "audio": false,
      "image": false,
      "video": false,
      "pdf": false
    },
    "interleaved": false
  },
  "release_date": "2026-11-28",
  "variants": {
    "none": {
      "reasoning": {
        "enabled": false,
        "effort": "none"
      }
    },
    "low": {
      "reasoning": {
        "enabled": true,
        "effort": "low"
      },
      "verbosity": "low"
    },
    "medium": {
      "reasoning": {
        "enabled": true,
        "effort": "medium"
      },
      "verbosity": "medium"
    },
    "high": {
      "reasoning": {
        "enabled": true,
        "effort": "high"
      },
      "verbosity": "high"
    },
    "xhigh": {
      "reasoning": {
        "enabled": true,
        "effort": "xhigh"
      },
      "verbosity": "xhigh"
    },
    "max": {
      "reasoning": {
        "enabled": true,
        "effort": "max"
      },
      "verbosity": "max"
    }
  },
  "isFree": false,
  "mayTrainOnYourPrompts": false,
  "ai_sdk_provider": "anthropic"
}
kilo/baidu/ernie-5.5-flash-preview:free
{
  "id": "baidu/ernie-5.5-flash-preview:free",
  "providerID": "kilo",
  "name": "Baidu: ERNIE-5.5-Flash-Preview (free)",
  "api": {
    "id": "baidu/ernie-5.5-flash-preview:free",
    "url": "https://ai-gateway.kilo.ai/api/v1/",
    "npm": "@kilocode/kilo-gateway"
  },
  "status": "active",
  "headers": {},
  "options": {
    "description": "ERNIE 5.5 Flash Preview is the latest foundation model in the ERNIE family, with comprehensive improvements in coding, agentic capabilities, knowledge work, and deep research. It has 280 billion total..."
  },
  "cost": {
    "input": 0,
    "output": 0,
    "cache": {
      "read": 0,
      "write": 0
    }
  },
  "limit": {
    "context": 1024000,
    "output": 921600
  },
  "capabilities": {
    "temperature": true,
    "reasoning": true,
    "attachment": false,
    "toolcall": true,
    "input": {
      "text": true,
      "audio": false,
      "image": false,
      "video": false,
      "pdf": false
    },
    "output": {
      "text": true,
      "audio": false,
      "image": false,
      "video": false,
      "pdf": false
    },
    "interleaved": false
  },
  "release_date": "2026-11-28",
  "variants": {
    "none": {
      "reasoning": {
        "enabled": false,
        "effort": "none"
      }
    },
    "low": {
      "reasoning": {
        "enabled": true,
        "effort": "low"
      }
    },
    "medium": {
      "reasoning": {
        "enabled": true,
        "effort": "medium"
      }
    },
    "high": {
      "reasoning": {
        "enabled": true,
        "effort": "high"
      }
    }
  },
  "isFree": true,
  "mayTrainOnYourPrompts": true
}
kilo/openrouter/auto
{
  "id": "openrouter/auto",
  "providerID": "kilo",
  "name": "OpenRouter Auto Router",
  "api": {
    "id": "openrouter/auto",
    "url": "https://ai-gateway.kilo.ai/api/v1/",
    "npm": "@kilocode/kilo-gateway"
  },
  "status": "active",
  "headers": {},
  "options": {
    "description": "Auto is OpenRouter’s flagship model router, built for general-purpose usage. It adapts to each request, choosing cost-optimal models and adjusting reasoning effort. It balances task difficulty, benchmark results, live prices,..."
  },
  "cost": {
    "input": 0,
    "output": 0,
    "cache": {
      "read": 0,
      "write": 0
    }
  },
  "limit": {
    "context": 2000000,
    "output": 400000
  },
  "capabilities": {
    "temperature": true,
    "reasoning": true,
    "attachment": true,
    "toolcall": true,
    "input": {
      "text": true,
      "audio": true,
      "image": true,
      "video": true,
      "pdf": false
    },
    "output": {
      "text": true,
      "audio": false,
      "image": true,
      "video": false,
      "pdf": false
    },
    "interleaved": false
  },
  "release_date": "2026-11-28",
  "variants": {},
  "isFree": false,
  "mayTrainOnYourPrompts": false
}
kilo/z-ai/glm-5v-turbo
{
  "id": "z-ai/glm-5v-turbo",
  "providerID": "kilo",
  "name": "Z.ai: GLM 5V Turbo",
  "api": {
    "id": "z-ai/glm-5v-turbo",
    "url": "https://ai-gateway.kilo.ai/api/v1/",
    "npm": "@kilocode/kilo-gateway"
  },
  "status": "active",
  "headers": {},
  "options": {
    "description": "GLM-5V-Turbo is Z.ai’s first native multimodal agent foundation model, built for vision-based coding and agent-driven tasks. It natively handles image, video, and text inputs, excels at long-horizon planning, complex coding,..."
  },
  "cost": {
    "input": 1.2,
    "output": 4,
    "cache": {
      "read": 0.24,
      "write": 0
    }
  },
  "limit": {
    "context": 202752,
    "output": 131072
  },
  "capabilities": {
    "temperature": true,
    "reasoning": true,
    "attachment": true,
    "toolcall": true,
    "input": {
      "text": true,
      "audio": false,
      "image": true,
      "video": true,
      "pdf": false
    },
    "output": {
      "text": true,
      "audio": false,
      "image": false,
      "video": false,
      "pdf": false
    },
    "interleaved": false
  },
  "release_date": "2026-11-28",
  "variants": {
    "instant": {
      "reasoning": {
        "enabled": false,
        "effort": "none"
      }
    },
    "thinking": {
      "reasoning": {
        "enabled": true,
        "effort": "high"
      }
    }
  },
  "isFree": false,
  "mayTrainOnYourPrompts": false
}
google-vertex/claude-haiku-5-5@default
{
  "id": "claude-haiku-5-5@default",
  "providerID": "google-vertex",
  "name": "Claude Haiku 5.5",
  "family": "claude-haiku",
  "api": {
    "id": "claude-haiku-5-5@default",
    "url": "",
    "npm": "@ai-sdk/google-vertex/anthropic"
  },
  "status": "active",
  "headers": {},
  "options": {},
  "cost": {
    "input": 0.1,
    "output": 0.5,
    "cache": {
      "read": 0.01,
      "write": 0.125
    },
    "tiers": [
      {
        "input": 0.5,
        "output": 2.5,
        "cache": {
          "read": 0.05,
          "write": 0.625
        },
        "tier": {
          "type": "context",
          "size": 100000
        }
      }
    ]
  },
  "limit": {
    "context": 1000000,
    "output": 128000
  },
  "capabilities": {
    "temperature": false,
    "reasoning": true,
    "attachment": true,
    "toolcall": true,
    "input": {
      "text": true,
      "audio": false,
      "image": true,
      "video": false,
      "pdf": true
    },
    "output": {
      "text": true,
      "audio": false,
      "image": false,
      "video": false,
      "pdf": false
    },
    "interleaved": false
  },
  "release_date": "2026-10-07",
  "variants": {
    "low": {
      "thinking": {
        "type": "adaptive",
        "display": "summarized"
      },
      "effort": "low"
    },
    "medium": {
      "thinking": {
        "type": "adaptive",
        "display": "summarized"
      },
      "effort": "medium"
    },
    "high": {
      "thinking": {
        "type": "adaptive",
        "display": "summarized"
      },
      "effort": "high"
    },
    "xhigh": {
      "thinking": {
        "type": "adaptive",
        "display": "summarized"
      },
      "effort": "xhigh"
    },
    "max": {
      "thinking": {
        "type": "adaptive",
        "display": "summarized"
      },
      "effort": "max"
    }
  }
}
groq/openai/gpt-oss-120b
{
  "id": "openai/gpt-oss-120b",
  "providerID": "groq",
  "name": "GPT OSS 120B",
  "family": "gpt-oss",
  "api": {
    "id": "openai/gpt-oss-120b",
    "url": "",
    "npm": "@ai-sdk/groq"
  },
  "status": "active",
  "headers": {},
  "options": {},
  "cost": {
    "input": 0.15,
    "output": 0.6,
    "cache": {
      "read": 0.075,
      "write": 0
    }
  },
  "limit": {
    "context": 131072,
    "output": 65536
  },
  "capabilities": {
    "temperature": true,
    "reasoning": true,
    "attachment": false,
    "toolcall": true,
    "input": {
      "text": true,
      "audio": false,
      "image": false,
      "video": false,
      "pdf": false
    },
    "output": {
      "text": true,
      "audio": false,
      "image": false,
      "video": false,
      "pdf": false
    },
    "interleaved": false
  },
  "release_date": "2025-08-05",
  "variants": {
    "low": {
      "reasoningEffort": "low"
    },
    "medium": {
      "reasoningEffort": "medium"
    },
    "high": {
      "reasoningEffort": "high"
    }
  }
}
`;

const MODELS_DEV_FIXTURE = {
  "zai-coding-plan": {
    "id": "zai-coding-plan",
    "env": [
      "ZHIPU_API_KEY"
    ],
    "npm": "@ai-sdk/openai-compatible",
    "api": "https://api.z.ai/api/coding/paas/v4",
    "name": "Z.AI Coding Plan",
    "doc": "https://docs.z.ai/devpack/overview",
    "models": {
      "glm-5.3": {
        "id": "glm-5.3",
        "name": "GLM-5.3",
        "description": "Flagship GLM model for long-horizon coding, agents, and complex project delivery",
        "family": "glm",
        "attachment": false,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "effort",
            "values": [
              "low",
              "high",
              "max"
            ]
          }
        ],
        "tool_call": true,
        "interleaved": {
          "field": "reasoning_content"
        },
        "structured_output": true,
        "temperature": true,
        "release_date": "2026-08-14",
        "last_updated": "2026-08-14",
        "modalities": {
          "input": [
            "text"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": true,
        "limit": {
          "context": 1000000,
          "output": 131072
        },
        "cost": {
          "input": 0,
          "output": 0,
          "cache_read": 0,
          "cache_write": 0
        },
        "canonical_model_id": "zhipuai/glm-5.3"
      },
      "glm-5.3-flash": {
        "id": "glm-5.3-flash",
        "name": "GLM-5.3-Flash",
        "description": "Native multimodal GLM model for efficient coding and long-horizon agent tasks",
        "family": "glm-flash",
        "attachment": true,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "effort",
            "values": [
              "low",
              "high",
              "max"
            ]
          }
        ],
        "tool_call": true,
        "interleaved": {
          "field": "reasoning_content"
        },
        "structured_output": true,
        "temperature": true,
        "release_date": "2026-08-26",
        "last_updated": "2026-08-26",
        "modalities": {
          "input": [
            "text",
            "image",
            "video",
            "pdf"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": true,
        "limit": {
          "context": 1000000,
          "output": 131072
        },
        "cost": {
          "input": 0,
          "output": 0,
          "cache_read": 0,
          "cache_write": 0
        },
        "canonical_model_id": "zhipuai/glm-5.3-flash"
      },
      "glm-5.4": {
        "id": "glm-5.4",
        "name": "GLM-5.4",
        "description": "Multimodal GLM flagship model for coding, agents, and complex project delivery",
        "family": "glm",
        "attachment": true,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "effort",
            "values": [
              "low",
              "high",
              "max"
            ]
          }
        ],
        "tool_call": true,
        "interleaved": {
          "field": "reasoning_content"
        },
        "structured_output": true,
        "temperature": true,
        "release_date": "2026-11-23",
        "last_updated": "2026-11-23",
        "modalities": {
          "input": [
            "text",
            "image",
            "video",
            "pdf"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": false,
        "limit": {
          "context": 1000000,
          "output": 131072
        },
        "cost": {
          "input": 0,
          "output": 0,
          "cache_read": 0,
          "cache_write": 0
        },
        "canonical_model_id": "zhipuai/glm-5.4"
      }
    }
  },
  "opencode": {
    "id": "opencode",
    "env": [
      "OPENCODE_API_KEY"
    ],
    "npm": "@ai-sdk/openai-compatible",
    "api": "https://opencode.ai/inference/openai/v1",
    "name": "OpenCode",
    "doc": "https://opencode.ai/v2/docs/console/models/",
    "models": {
      "kimi-k2.6": {
        "id": "kimi-k2.6",
        "name": "Kimi K2.6",
        "description": "Kimi multimodal agent model for visual understanding, coding, and planning",
        "family": "kimi",
        "attachment": true,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "toggle"
          }
        ],
        "tool_call": true,
        "interleaved": {
          "field": "reasoning_content"
        },
        "temperature": true,
        "knowledge": "2025-01",
        "release_date": "2026-04-20",
        "last_updated": "2026-04-20",
        "modalities": {
          "input": [
            "text",
            "image",
            "video"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": true,
        "limit": {
          "context": 262144,
          "output": 65536
        },
        "status": "deprecated",
        "provider": {
          "api": "https://opencode.ai/inference/openai/v1"
        },
        "cost": {
          "input": 0.95,
          "output": 4,
          "cache_read": 0.16
        },
        "canonical_model_id": "moonshotai/kimi-k2.6"
      },
      "big-pickle": {
        "id": "big-pickle",
        "name": "Big Pickle",
        "description": "Reasoning model for deliberate analysis, multi-step problem solving, and tool use",
        "family": "big-pickle",
        "attachment": false,
        "reasoning": true,
        "reasoning_options": [],
        "tool_call": true,
        "interleaved": {
          "field": "reasoning_content"
        },
        "structured_output": true,
        "temperature": true,
        "knowledge": "2025-01",
        "release_date": "2025-10-17",
        "last_updated": "2025-10-17",
        "modalities": {
          "input": [
            "text"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": false,
        "limit": {
          "context": 200000,
          "input": 160000,
          "output": 32000
        },
        "provider": {
          "api": "https://opencode.ai/inference/openai/v1"
        },
        "cost": {
          "input": 0,
          "output": 0,
          "cache_read": 0,
          "cache_write": 0
        }
      },
      "hy4-flash-free": {
        "id": "hy4-flash-free",
        "name": "Hy4 flash Free",
        "description": "Tencent's lower-cost Hy4 tier for everyday agent and productivity tasks, with image understanding and a 1M-token context window.",
        "family": "hy-flash-free",
        "attachment": true,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "effort",
            "values": [
              "none",
              "high"
            ]
          }
        ],
        "tool_call": true,
        "temperature": true,
        "release_date": "2026-11-16",
        "last_updated": "2026-11-16",
        "modalities": {
          "input": [
            "text",
            "image"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": true,
        "limit": {
          "context": 1048576,
          "input": 983040,
          "output": 65536
        },
        "provider": {
          "api": "https://opencode.ai/inference/openai/v1"
        },
        "cost": {
          "input": 0,
          "output": 0,
          "cache_read": 0
        },
        "canonical_model_id": "tencent/hy4-flash"
      }
    }
  },
  "google-vertex": {
    "id": "google-vertex",
    "env": [
      "GOOGLE_VERTEX_PROJECT",
      "GOOGLE_VERTEX_LOCATION",
      "GOOGLE_APPLICATION_CREDENTIALS"
    ],
    "npm": "@ai-sdk/google-vertex",
    "api": null,
    "name": "Vertex",
    "doc": "https://cloud.google.com/vertex-ai/generative-ai/docs/models",
    "models": {
      "claude-haiku-5-5@default": {
        "id": "claude-haiku-5-5@default",
        "name": "Claude Haiku 5.5",
        "description": "Fast Claude model for responsive assistance, classification, and lightweight agents",
        "family": "claude-haiku",
        "attachment": true,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "toggle"
          },
          {
            "type": "effort",
            "values": [
              "low",
              "medium",
              "high",
              "xhigh",
              "max"
            ]
          }
        ],
        "tool_call": true,
        "structured_output": true,
        "temperature": false,
        "knowledge": "2026-06",
        "release_date": "2026-10-07",
        "last_updated": "2026-10-07",
        "modalities": {
          "input": [
            "text",
            "image",
            "pdf"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": false,
        "limit": {
          "context": 1000000,
          "output": 128000
        },
        "provider": {
          "npm": "@ai-sdk/google-vertex/anthropic"
        },
        "cost": {
          "input": 0.1,
          "output": 0.5,
          "cache_read": 0.01,
          "cache_write": 0.125,
          "tiers": [
            {
              "input": 0.5,
              "output": 2.5,
              "cache_read": 0.05,
              "cache_write": 0.625,
              "tier": {
                "type": "context",
                "size": 100000
              }
            }
          ]
        },
        "canonical_model_id": "anthropic/claude-haiku-5-5"
      },
      "claude-fable-5-2@default": {
        "id": "claude-fable-5-2@default",
        "name": "Claude Fable 5.2",
        "description": "Claude model for demanding reasoning and long-horizon agentic work",
        "family": "claude-fable",
        "attachment": true,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "effort",
            "values": [
              "low",
              "medium",
              "high",
              "xhigh",
              "max"
            ]
          }
        ],
        "tool_call": true,
        "structured_output": true,
        "temperature": false,
        "knowledge": "2026-06",
        "release_date": "2026-11-09",
        "last_updated": "2026-11-09",
        "modalities": {
          "input": [
            "text",
            "image",
            "pdf"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": false,
        "limit": {
          "context": 1000000,
          "output": 128000
        },
        "experimental": {
          "modes": {
            "fast": {
              "cost": {
                "input": 16,
                "output": 80,
                "cache_read": 0.4,
                "cache_write": 20
              },
              "provider": {
                "body": {
                  "speed": "fast"
                }
              }
            }
          }
        },
        "provider": {
          "npm": "@ai-sdk/google-vertex/anthropic"
        },
        "cost": {
          "input": 8,
          "output": 40,
          "cache_read": 0.2,
          "cache_write": 10
        },
        "canonical_model_id": "anthropic/claude-fable-5-2"
      },
      "gemini-4-hydrogen": {
        "id": "gemini-4-hydrogen",
        "name": "Gemini 4 Hydrogen",
        "description": "Google's Gemini 4 model for everyday coding and agentic workflows, with four thinking levels and a 1M-token context window",
        "family": "gemini",
        "attachment": true,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "effort",
            "values": [
              "low",
              "medium",
              "high",
              "xhigh"
            ]
          }
        ],
        "tool_call": true,
        "structured_output": true,
        "temperature": false,
        "knowledge": "2026-03",
        "release_date": "2026-11-12",
        "last_updated": "2026-11-12",
        "modalities": {
          "input": [
            "text",
            "image",
            "video",
            "audio",
            "pdf"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": false,
        "limit": {
          "context": 1048576,
          "output": 65536
        },
        "cost": {
          "input": 1.5,
          "output": 7.5,
          "cache_read": 0.075,
          "input_audio": 1.5
        },
        "canonical_model_id": "google/gemini-4-hydrogen"
      }
    }
  },
  "zai": {
    "id": "zai",
    "env": [
      "ZHIPU_API_KEY"
    ],
    "npm": "@ai-sdk/openai-compatible",
    "api": "https://api.z.ai/api/paas/v4",
    "name": "Z.AI",
    "doc": "https://docs.z.ai/guides/overview/pricing",
    "models": {
      "glm-5.3-flashx-legal": {
        "id": "glm-5.3-flashx-legal",
        "name": "GLM-5.3-FlashX-Legal",
        "description": "GLM-5.3-FlashX tuned for legal workflows: legal research, contract review and document drafting",
        "family": "glm-flash-legal",
        "attachment": true,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "effort",
            "values": [
              "low",
              "high",
              "max"
            ]
          }
        ],
        "tool_call": true,
        "interleaved": {
          "field": "reasoning_content"
        },
        "structured_output": true,
        "temperature": true,
        "release_date": "2026-11-02",
        "last_updated": "2026-11-02",
        "modalities": {
          "input": [
            "text",
            "image",
            "video",
            "pdf"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": false,
        "limit": {
          "context": 1000000,
          "output": 131072
        },
        "cost": {
          "input": 0.37,
          "output": 1.25,
          "cache_read": 0.075,
          "cache_write": 0
        },
        "canonical_model_id": "zhipuai/glm-5.3-flashx-legal"
      },
      "glm-4.5-flash": {
        "id": "glm-4.5-flash",
        "name": "GLM-4.5-Flash",
        "description": "Efficient GLM model for fast reasoning, coding, and agent workflows",
        "family": "glm-flash",
        "attachment": false,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "toggle"
          }
        ],
        "tool_call": true,
        "interleaved": {
          "field": "reasoning_content"
        },
        "temperature": true,
        "knowledge": "2025-04",
        "release_date": "2025-07-28",
        "last_updated": "2025-07-28",
        "modalities": {
          "input": [
            "text"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": false,
        "limit": {
          "context": 131072,
          "output": 98304
        },
        "cost": {
          "input": 0,
          "output": 0,
          "cache_read": 0,
          "cache_write": 0
        },
        "canonical_model_id": "zhipuai/glm-4.5-flash"
      }
    }
  },
  "groq": {
    "id": "groq",
    "env": [
      "GROQ_API_KEY"
    ],
    "npm": "@ai-sdk/groq",
    "api": null,
    "name": "Groq",
    "doc": "https://console.groq.com/docs/models",
    "models": {
      "openai/gpt-oss-120b": {
        "id": "openai/gpt-oss-120b",
        "name": "GPT OSS 120B",
        "description": "Open GPT reasoning model for self-hosted agents and controllable deployments",
        "family": "gpt-oss",
        "attachment": false,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "effort",
            "values": [
              "low",
              "medium",
              "high"
            ]
          }
        ],
        "tool_call": true,
        "structured_output": true,
        "temperature": true,
        "knowledge": "2024-06",
        "release_date": "2025-08-05",
        "last_updated": "2025-08-05",
        "modalities": {
          "input": [
            "text"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": true,
        "limit": {
          "context": 131072,
          "output": 65536
        },
        "cost": {
          "input": 0.15,
          "output": 0.6,
          "cache_read": 0.075
        },
        "canonical_model_id": "openai/gpt-oss-120b"
      }
    }
  },
  "mystery-sub": {
    "id": "mystery-sub",
    "env": [],
    "npm": "@ai-sdk/openai-compatible",
    "api": "https://example.invalid/v1",
    "name": "Mystery Sub",
    "doc": "https://example.invalid",
    "models": {
      "mystery-1": {
        "id": "mystery-1",
        "name": "Mystery One",
        "description": "Multimodal GLM flagship model for coding, agents, and complex project delivery",
        "family": "mystery",
        "attachment": true,
        "reasoning": true,
        "reasoning_options": [
          {
            "type": "effort",
            "values": [
              "low",
              "high",
              "max"
            ]
          }
        ],
        "tool_call": true,
        "interleaved": {
          "field": "reasoning_content"
        },
        "structured_output": true,
        "temperature": true,
        "release_date": null,
        "last_updated": "2026-11-23",
        "modalities": {
          "input": [
            "text",
            "image",
            "video",
            "pdf"
          ],
          "output": [
            "text"
          ]
        },
        "open_weights": false,
        "limit": {
          "context": 1000000,
          "output": 131072
        },
        "cost": {
          "input": 0,
          "output": 0,
          "cache_read": 0,
          "cache_write": 0
        },
        "canonical_model_id": "zhipuai/glm-5.4",
        "status": null
      }
    }
  }
};

/** The real zclaude resolver-cache shape (glm-5.4 flagship, 2026-11-28). */
const RESOLVER_CACHE_FIXTURE = {
  checked: Math.floor(NOW / 1000),
  last_attempt: Math.floor(NOW / 1000),
  flagship: 'glm-5.4',
  flagship_ctx: '[1m]',
  flash: 'glm-5.3-flash',
  flash_ctx: '[1m]',
  plan_models: ['glm-5.3', 'glm-5.3-flash', 'glm-5.4'],
};

/** The four real modelSettings keys in ~/.claude/settings.json (bonsai excluded). */
const CLAUDE_SETTINGS_FIXTURE = {
  modelSettings: {
    'bonsai-2-27b': { effortLevel: 'medium' },
    'claude-fable-5': { effortLevel: 'xhigh' },
    'claude-fable-5-1': { effortLevel: 'medium' },
    'claude-opus-5': { effortLevel: 'medium' },
  },
};

/** REAL z.ai devpack overview table snapshot (curl 2026-11-28 ~10:50Z), verbatim. */
const ZAI_DOCS_FIXTURE = String.raw`<table>
  <thead>
    <tr>
      <th>Product Type</th>
      <th>Product</th>
      <th>Input Multiplier</th>
      <th>Cached Input Multiplier</th>
      <th>Output Multiplier</th>
    </tr>
  </thead>

  <tbody>
    <tr>
      <td rowSpan="3">Model</td>
      <td>GLM-5.4</td>
      <td>4.6</td>
      <td>1.1</td>
      <td>16</td>
    </tr>

    <tr>
      <td>GLM-5.3</td>
      <td>6.9</td>
      <td>1.7</td>
      <td>24</td>
    </tr>

    <tr>
      <td>GLM-5.3-Flash\
      (Including MCP for visual understanding)</td>
      <td>~~2.3~~ 1.15</td>
      <td>~~0.56~~ 0.28</td>
      <td>~~8~~ 4</td>
    </tr>

    <tr>
      <td rowSpan="3">MCP Server</td>
      <td>Web Search</td>
      <td>—</td>
      <td>—</td>
      <td>1.2</td>
    </tr>

    <tr>
      <td>Web Reader</td>
      <td>—</td>
      <td>—</td>
      <td>1.2</td>
    </tr>

    <tr>
      <td>Zread</td>
      <td>—</td>
      <td>—</td>
      <td>1.2</td>
    </tr>
  </tbody>
</table>

**During off-peak hours, model usage is charged at 50% of the standard credit rate**.

> [!NOTE]
>
> **Peak hours**: Monday to Friday, 14:00–18:00 Singapore Standard Time (UTC+8).
`;

/**
 * The module under test is loaded DYNAMICALLY through a computed specifier:
 * a static import would fail the whole build while the module is still
 * unimplemented (noEmitOnError), and the red-first run must COMPILE and fail
 * at runtime instead.
 */
const CATALOG_MODULE_SPEC = '../src/lib/maintenance/jobs/cli-model-catalog.js';
/**
 * Committed probe fixture (real agy `models` stdout shape: banner, then
 * `<id>\t<label>` lines). Loaded relative to the compiled test file
 * (pa/dist/tests → two ups land on pa/), never a machine-local absolute path
 * (the pre-2026-11-29 Windows path made both agy tests Mac-red).
 */
const AGY_MODELS_FIXTURE = join(__dirname, '..', '..', 'tests', 'fixtures', 'agy-models-sample.txt');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadCatalogMod(): Promise<any> {
  return await import(CATALOG_MODULE_SPEC);
}

/** Minimal config worker — only the fields the job reads. */
function worker(name: string, modelValues: string[] | undefined, pinned?: [string, string]) {
  const w: Record<string, unknown> = { name };
  if (modelValues !== undefined) {
    w.tunables = { model: { args: ['--model', '{value}'], values: modelValues } };
  }
  if (pinned) w.args = pinned;
  return w;
}

function ctx(now: number = NOW): MaintenanceJobContext {
  return { now, everyMs: 86_400_000 };
}

/** Deterministic source files for the two dynamic classes, in the temp home. */
async function writeDynamicFixtures(homeDir: string): Promise<{ cachePath: string; settingsPath: string; claudeCatalogDir: string }> {
  const cachePath = join(homeDir, 'zclaude-resolved.json');
  const settingsPath = join(homeDir, 'claude-settings.json');
  await writeFile(cachePath, JSON.stringify(RESOLVER_CACHE_FIXTURE), 'utf8');
  await writeFile(settingsPath, JSON.stringify(CLAUDE_SETTINGS_FIXTURE), 'utf8');
  // Brief 04: every test that can reach the claude row must pin an EMPTY CLI
  // catalog dir, or the default dir would read the real machine's cache.
  const claudeCatalogDir = join(homeDir, 'claude-model-catalog-empty');
  await mkdir(claudeCatalogDir, { recursive: true });
  return { cachePath, settingsPath, claudeCatalogDir };
}

/** No-network, fixed-clock options for any build that may resolve zclaude/claude. */
function fixtureOpts(
  fixtures: { cachePath: string; settingsPath: string; claudeCatalogDir: string },
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    now: NOW,
    home,
    zclaudeCachePath: fixtures.cachePath,
    claudeSettingsPath: fixtures.settingsPath,
    claudeCatalogDir: fixtures.claudeCatalogDir,
    zaiDocsFetch: async () => null,
    modelsDevFetch: async () => null,
    ...extra,
  };
}

let home = '';
const extraDirs: string[] = [];

/** An OS temp dir owned by this test, removed in afterEach. */
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  extraDirs.push(dir);
  return dir;
}

beforeEach(async () => {
  home = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(home);
  for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Registry registration
// ---------------------------------------------------------------------------

describe('cli-model-catalog registration', () => {
  it('is registered in MAINTENANCE_JOBS for host pa, daily, non-destructive, idle-gated', () => {
    const job = findJob('cli-model-catalog');
    assert.ok(job, 'cli-model-catalog should be registered');
    assert.equal(job!.host, 'pa');
    const everyMs = typeof job!.everyMs === 'function' ? job!.everyMs() : job!.everyMs;
    assert.equal(everyMs, 86_400_000, 'daily cadence');
    assert.equal(job!.destructive, false, 'it only writes its own output file — not retention');
    assert.equal(job!.shedWhenDegraded, true);
    assert.deepEqual(job!.targets, [], 'own-state writes are not retention targets');
    assert.equal(job!.runWhen, 'idle');
  });
});

// ---------------------------------------------------------------------------
// Static dated catalogs
// ---------------------------------------------------------------------------

describe('static catalog derivation', () => {
  it('zclaude: resolver-cache glm-5.4 lineup is live; retired config values become deprecated', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [
      worker('zclaude', ['glm-5.3', 'glm-5.3[1m]', 'glm-4.7', 'glm-5-turbo', 'fable', 'opus', 'sonnet', 'haiku']),
    ]);
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures));
    const z = catalog.workers['zclaude'];
    assert.ok(z, 'zclaude gets a catalog entry');
    assert.equal(z.probed, false, 'resolver cache is a file read, not a live probe');
    assert.equal(mod.PROBED_CLIS['zclaude'], undefined, 'Q6: z.ai-billed worker never joins PROBED_CLIS');
    assert.ok(z.source.includes('resolver cache ~/.local/share/zclaude/models-resolved.json'), 'source names the resolver cache');
    assert.ok(z.source.includes(ISO_NOW), 'source names when the resolver fetched docs.z.ai');
    // Operator display rule (2026-10-30): ONLY the two full-1M rows are live.
    assert.deepEqual(z.live, ['glm-5.4[1m]', 'glm-5.3-flash[1m]']);
    assert.equal(z.default, 'glm-5.4[1m]', 'default follows the cache flagship');
    // Bare plan ids + the shim's alias ladder stay dispatch-valid as aliases, hidden from live.
    for (const id of ['glm-5.3', 'glm-5.3-flash', 'glm-5.4', 'fable', 'opus', 'sonnet', 'haiku']) {
      assert.ok(!z.live.includes(id), `not a live row: ${id}`);
      assert.ok(z.aliases?.includes(id), `alias (dispatch-valid): ${id}`);
      assert.equal(catalog.deprecated['zclaude'][id], undefined, `alias never deprecated: ${id}`);
    }
    assert.ok(!z.live.includes('glm-4.7'), 'retired alias not live');
    assert.deepEqual(catalog.deprecated['zclaude']['glm-4.7'], {
      lastSeenAt: ISO_NOW,
      lastSource: 'declared',
    });
    assert.ok(catalog.deprecated['zclaude']['glm-5-turbo'], 'glm-5-turbo deprecated');
    // aliases field contains the bare plan ids and alias ladder, never the live rows
    assert.ok(!z.aliases?.includes('glm-5.4[1m]'), 'live rows are not duplicated into aliases');
    assert.ok(!z.aliases?.includes('glm-5.3-flash[1m]'), 'live rows are not duplicated into aliases');
    assert.ok(z.aliases?.includes('fable'), 'aliases contains fable');
    assert.ok(z.aliases?.includes('opus'), 'aliases contains opus');
    assert.ok(z.aliases?.includes('sonnet'), 'aliases contains sonnet');
    assert.ok(z.aliases?.includes('haiku'), 'aliases contains haiku');
  });

  it('lines parser (kilo/opencode): -free / :free suffix flags details.free; same id without suffix is paid', async () => {
    const mod = await loadCatalogMod();
    const out = mod.parseProbeStdout(
      ['kilo/vendor/model-x-free', 'kilo/vendor/model-x', 'openrouter/acme/model-y:free', 'openrouter/acme/model-y'].join('\n'),
      'lines',
    );
    assert.equal(out.details['kilo/vendor/model-x-free'].free, true);
    assert.equal(out.details['kilo/vendor/model-x'].free, false);
    assert.equal(out.details['openrouter/acme/model-y:free'].free, true);
    assert.equal(out.details['openrouter/acme/model-y'].free, false);
    assert.equal(out.live.length, 4, 'every line stays a live id');
  });

  it('claude: settings.json modelSettings keys + ladder are live; no bonsai', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures));
    const c = catalog.workers['claude'];
    assert.ok(c, 'claude gets a settings-derived entry despite no declared values');
    for (const id of ['opus', 'sonnet', 'haiku', 'opusplan', 'fable', 'claude-fable-5', 'claude-fable-5-1', 'claude-opus-5']) {
      assert.ok(c.live.includes(id), `claude live id: ${id}`);
    }
    assert.ok(!c.live.includes('bonsai-2-27b'), 'bonsai-2-27b excluded (never a real model)');
    assert.equal(c.default, 'opus', 'claude Q2 default is opus');
    assert.ok(c.source.includes('~/.claude/settings.json modelSettings (read ' + ISO_NOW + ')'), 'source names the read time');
    assert.ok(c.source.includes('bonsai-2-27b excluded'), 'source records the exclusion');
  });

  it('agy: current gemini families live; older families + foreign-pool names deprecated', async () => {
    const mod = await loadCatalogMod();
    const agyModels = readFileSync(AGY_MODELS_FIXTURE, 'utf8');
    await createTempConfig(home, [
      worker('agy', [
        'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low',
        'gemini-3.7-flash-high', 'gemini-3.7-flash-medium', 'gemini-3.7-flash-low',
        'gemini-3.6-flash-high', 'gemini-3.6-flash-medium', 'gemini-3.6-flash-low',
        'gemini-3.1-pro-high', 'gemini-3.1-pro-low',
        'claude-sonnet-5-5',
      ]),
    ]);
    const catalog = await mod.buildModelCatalog({ now: NOW, probe: async (cli: string | undefined) => cli === 'agy' ? agyModels : null });
    const a = catalog.workers['agy'];
    assert.ok(a.probed, 'agy is a probe worker');
    assert.deepEqual(a.live, ['gemini-3.8-flash-high','gemini-3.8-flash-medium','gemini-3.8-flash-low','claude-sonnet-4-6','claude-opus-4-6-thinking','gpt-oss-120b-medium'], 'live set from agy probe');
    assert.equal(a.details['claude-sonnet-4-6'].label, 'Claude Sonnet 4.6 (Thinking)', 'claude-sonnet-4-6 label');
    assert.ok(catalog.deprecated['agy']['gemini-3.7-flash-high'], 'gemini-3.7-flash-high deprecated');
    assert.ok(catalog.deprecated['agy']['claude-sonnet-5-5'], 'claude-sonnet-5-5 deprecated');
    assert.ok(!(catalog.deprecated['agy']['claude-sonnet-4-6']), 'claude-sonnet-4-6 not deprecated');
    assert.ok(!(catalog.deprecated['agy']['claude-opus-4-6-thinking']), 'claude-opus-4-6-thinking not deprecated');
    assert.ok(!(catalog.deprecated['agy']['gpt-oss-120b-medium']), 'gpt-oss-120b-medium not deprecated');
    assert.equal(a.default, undefined, 'agy has no hardcoded default');
  });

  it('config-declared custom pool is live verbatim (no static entry)', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [
      worker('custom-pool', ['claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b-medium']),
    ]);
    const catalog = await mod.buildModelCatalog({ now: NOW });
    const a = catalog.workers['custom-pool'];
    assert.deepEqual(a.live, ['claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b-medium']);
    assert.equal(a.probed, false);
    assert.equal(a.default, undefined, 'no static catalog entry ⇒ no default');
  });

  it('devin: a failed probe with no cache leaves the worker out (devin moved to PROBED_CLIS in 2026-10-28)', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('devin', [])]);
    const catalog = await mod.buildModelCatalog({ now: NOW, probe: async () => null });
    assert.equal(catalog.workers['devin'], undefined, 'devin no longer has a static catalog; probe required');
  });
});

// ---------------------------------------------------------------------------
// Config-values fallback class + workers without any catalog
// ---------------------------------------------------------------------------

describe('config-values class', () => {
  it('a worker with declared values but no doc/probe gets its values verbatim, unverified source', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('kgzclaude', ['glm-5.3-flash'])]);
    const catalog = await mod.buildModelCatalog({ now: NOW });
    const k = catalog.workers['kgzclaude'];
    assert.deepEqual(k.live, ['glm-5.3-flash']);
    assert.ok(k.source.includes('config values (unverified lineup)'));
    assert.equal(k.probed, false);
  });

  it('a worker with no list command, no doc and no declared values gets NO catalog entry', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('no-such-cli', undefined)]);
    const catalog = await mod.buildModelCatalog({ now: NOW, probe: async () => null });
    assert.equal(catalog.workers['no-such-cli'], undefined, 'no invented lineup for an unknown worker');
    assert.equal(catalog.deprecated['no-such-cli'], undefined);
  });
});

// ---------------------------------------------------------------------------
// Live probes (mocked — never a real spawn in tests)
// ---------------------------------------------------------------------------

describe('live probes', () => {
  it('opencode/kilo models output parses one id per line; empty lines dropped', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('opencode', undefined), worker('kilo', undefined)]);
    const probe = async (cli: string | undefined): Promise<string | null> =>
      cli === 'opencode'
        ? 'opencode/gpt-oss-120b-medium\n\nopencode/qwen3.8-27b@free\n'
        : cli === 'kilo'
          ? '~kilo/kilo-auto-free-latest\n~kilo/kilo-auto-balanced-latest\n'
          : null;
    const catalog = await mod.buildModelCatalog({ now: NOW, probe, modelsDevFetch: async () => null });
    const o = catalog.workers['opencode'];
    assert.equal(o.probed, true);
    assert.deepEqual(o.live, ['opencode/gpt-oss-120b-medium', 'opencode/qwen3.8-27b@free']);
    const k = catalog.workers['kilo'];
    assert.equal(k.probed, true);
    assert.deepEqual(k.live, ['~kilo/kilo-auto-free-latest', '~kilo/kilo-auto-balanced-latest']);
  });

  it('a failed probe falls back to the stale cached entry from the previous catalog file', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('opencode', undefined)]);
    const catalogPath = join(home, 'model-catalog.json');
    const previous = {
      version: 1,
      generatedAt: new Date(NOW - 86_400_000).toISOString(),
      workers: { opencode: { live: ['opencode/old-free'], source: 'live probe', probed: true } },
      deprecated: {},
    };
    await writeFile(catalogPath, JSON.stringify(previous, null, 2), 'utf8');
    const catalog = await mod.buildModelCatalog({ now: NOW, probe: async () => null, modelsDevFetch: async () => null });
    const o = catalog.workers['opencode'];
    assert.deepEqual(o.live, ['opencode/old-free'], 'stale cached list kept, never an empty set');
    assert.equal(o.probed, false, 'fallback is honestly marked unprobed');
    assert.ok(o.note, 'fallback carries a note');
  });

  // 2026-11-15: the stale fallback copied ONLY `live`. One failed devin probe
  // (90 s budget, a busy or quota-refusing CLI) then produced a catalog where
  // every model read paid — no Free/Paid split and no per-effort prices on the
  // Models page — family slugs resurfaced as model rows, and aliases lost the
  // free-only inheritance. The cached per-id facts describe the same ids as
  // the cached lineup, so they travel with it.
  it('a failed devin probe keeps the cached aliases, aliasTargets, details (free + pricing) and default', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('devin', undefined)]);
    const catalogPath = join(home, 'model-catalog.json');
    const details = {
      'swe-2-high': { label: 'SWE-2 High', family: 'SWE-2', free: true, costTier: 'Free', inputPerM: 0, cachedInputPerM: 0, outputPerM: 0 },
      'swe-2-medium-lightning': { label: 'SWE-2 Medium Lightning', family: 'SWE-2', free: false, costTier: 'High cost', inputPerM: 1, cachedInputPerM: 0.1, outputPerM: 5 },
    };
    const previous = {
      version: 1,
      generatedAt: new Date(NOW - 86_400_000).toISOString(),
      workers: {
        devin: {
          live: ['swe-2-high', 'swe-2-medium-lightning', 'swe-2', 'swe'],
          source: 'live probe: devin models list --format json',
          probed: true,
          aliases: ['swe-2', 'swe'],
          aliasTargets: { 'swe-2': ['swe-2-high', 'swe-2-medium-lightning'], swe: ['swe-2-high', 'swe-2-medium-lightning'] },
          details,
          default: 'swe-2-high',
        },
      },
      deprecated: {},
    };
    await writeFile(catalogPath, JSON.stringify(previous, null, 2), 'utf8');
    const catalog = await mod.buildModelCatalog({ now: NOW, probe: async () => null });
    const d = catalog.workers['devin'];
    assert.equal(d.probed, false, 'still honestly marked unprobed');
    assert.ok(d.note, 'still carries the fallback note');
    assert.deepEqual(d.live, previous.workers.devin.live);
    assert.deepEqual(d.aliases, ['swe-2', 'swe'], 'family slugs stay aliases, not model rows');
    assert.deepEqual(d.aliasTargets, previous.workers.devin.aliasTargets);
    assert.deepEqual(d.details, details, 'free flags and per-variant prices survive the failed probe');
    assert.equal(d.default, 'swe-2-high');
    // The written catalog feeds the paid-refusal bench scope: with the cached
    // details the paid variant is still positively identified as paid.
    const { isDevinPaidModelRefusal } = await import('../src/rate-limits-devin.js');
    assert.equal(isDevinPaidModelRefusal('devin-swe-2-medium-lightning', catalog), true);
    assert.equal(isDevinPaidModelRefusal('devin-swe-2-high', catalog), false);
  });

  it('a probe that exits 0 but parses to NO ids is a failed probe: the cached lineup stands', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('devin', undefined)]);
    const previous = {
      version: 1,
      generatedAt: new Date(NOW - 86_400_000).toISOString(),
      workers: { devin: { live: ['swe-2-high'], source: 'live probe', probed: true, details: { 'swe-2-high': { free: true } } } },
      deprecated: {},
    };
    await writeFile(join(home, 'model-catalog.json'), JSON.stringify(previous), 'utf8');
    // Output drift: a banner where the model list should be.
    const catalog = await mod.buildModelCatalog({ now: NOW, probe: async () => 'Pro · 91% remaining (resets in 15h 57m)\nversion: v3000.11.228\n' });
    const d = catalog.workers['devin'];
    assert.deepEqual(d.live, ['swe-2-high'], 'never an empty lineup that would retire every model');
    assert.equal(d.probed, false);
    assert.deepEqual(d.details, { 'swe-2-high': { free: true } });
  });

  it('an empty-parse probe with no cache leaves the worker out (no empty entry)', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('devin', undefined)]);
    const catalog = await mod.buildModelCatalog({ now: NOW, probe: async () => 'nothing recognisable\n' });
    assert.equal(catalog.workers['devin'], undefined);
  });

  it('a cached default that is not in the cached lineup is not carried', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('devin', undefined)]);
    const previous = {
      version: 1,
      generatedAt: new Date(NOW - 86_400_000).toISOString(),
      workers: { devin: { live: ['swe-2-high'], source: 'live probe', probed: true, default: 'gone-model', details: 'not-an-object' } },
      deprecated: {},
    };
    await writeFile(join(home, 'model-catalog.json'), JSON.stringify(previous), 'utf8');
    const catalog = await mod.buildModelCatalog({ now: NOW, probe: async () => null });
    assert.equal(catalog.workers['devin'].default, undefined);
    assert.equal(catalog.workers['devin'].details, undefined, 'a shape-wrong details block is not carried');
  });

  it('a failed probe with NO cached entry and no static catalog leaves the worker out', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('opencode', undefined)]);
    const catalog = await mod.buildModelCatalog({ now: NOW, probe: async () => null });
    assert.equal(catalog.workers['opencode'], undefined);
  });

  it('parseAgyModels: banner line dropped, CRLF input handled, TAB-less lines dropped', async () => {
    const mod = await loadCatalogMod();
    const agyOutput = ['Fetching available models...',
      'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
      'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
      'no-tab-line',
      '\r\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\r\n',
    ].join('\n');
    const out = mod.parseAgyModels(agyOutput);
    assert.deepEqual(out.live, ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low'], 'banner and TAB-less lines dropped');
    assert.equal(out.details['gemini-3.8-flash-high'].label, 'Gemini 3.8 Flash (High)', 'label parsed correctly');
    assert.deepEqual(out.details['gemini-3.8-flash-medium'].label, 'Gemini 3.8 Flash (Medium)', 'medium label');
    assert.deepEqual(out.details['gemini-3.8-flash-low'].label, 'Gemini 3.8 Flash (Low)', 'low label');
    const ws = mod.parseAgyModels('Fetching available models...\nbad id\tLabel\ngood-id\tGood');
    assert.deepEqual(ws.live, ['good-id'], 'an id containing whitespace is dropped');
    const ws2 = mod.parseAgyModels('Fetching available models...\nbad id\tLabel\ngood-id\tGood');
    assert.deepEqual(ws2.live, ['good-id'], 'whitespace-containing id is dropped, tab-separated good id kept');
  });

  it('keep-last-good: agy probe failed, previous catalog entry preserved', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('agy', ['gemini-3.8-flash-high'])]);
    // Write a previous catalog with agy having some live models
    const catalogPath = join(home, 'model-catalog.json');
    const previous = {
      version: 1,
      generatedAt: new Date(NOW - 86_400_000).toISOString(),
      workers: { agy: { live: ['gemini-3.7-flash-high', 'gemini-3.7-flash-medium'], source: 'static', probed: false } },
      deprecated: {},
    };
    await writeFile(catalogPath, JSON.stringify(previous, null, 2), 'utf8');
    const catalog = await mod.buildModelCatalog({ now: NOW, probe: async (cli: string) => null });
    const a = catalog.workers['agy'];
    assert.ok(a, 'agy present');
    assert.equal(a.probed, false, 'probe failed, not re-probed');
    assert.deepEqual(a.live, ['gemini-3.7-flash-high', 'gemini-3.7-flash-medium'], 'previous live set preserved');
  });

  it('codex: parseCodexModels parses JSON, keeps list-visibility, sorts by priority', async () => {
    const mod = await loadCatalogMod();
    assert.equal(typeof mod.parseCodexModels, 'function');
    const linesJson = JSON.stringify({
      models: [
        { slug: 'gpt-5-terra', display_name: 'GPT-5', visibility: 'list', priority: 10 },
        { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6', visibility: 'hidden', priority: 5 },
        { slug: 'o3', display_name: 'o3', visibility: 'list', priority: 1 },
        { slug: '', display_name: 'bad', visibility: 'list', priority: 0 },
      ],
    });
    assert.deepEqual(mod.parseCodexModels(linesJson).live, ['o3', 'gpt-5-terra'], 'only list-visibility slugs, sorted by priority');
    assert.deepEqual(mod.parseCodexModels('not json').live, [], 'unparseable → empty');
    assert.deepEqual(mod.parseCodexModels('').live, [], 'empty → empty');
  });

  it('devin: parses family headers + variants, keeps [1m] variants, dedups', async () => {
    const mod = await loadCatalogMod();
    assert.equal(typeof mod.parseDevinModels, 'function');
    // Real format: `Name (slug)` family header, indented `<id>  <name>  [<ctx>, <price>]` variant lines.
    const devinOut = [
      'SWE 2 (swe-2)',
      '  swe-2        SWE 2      [262K context, Free]',
      '',
      '  swe-2[1m]    SWE 2 1M   [1M context, $1/M]',
      '  swe-2-max    SWE 2 Max  [262K context, $3/M]',
      '  swe-2        SWE 2      [262K context, Free]',
    ].join('\n');
    const out = mod.parseDevinModels(devinOut);
    assert.deepEqual(out.live, ['swe-2', 'swe-2[1m]', 'swe-2-max'], '[1m] variant kept as its own id, blanks dropped, duplicate swe-2 deduped');
    assert.deepEqual(out.aliases, ['swe-2'], 'family slug is the alias');
    assert.equal(out.details['swe-2'].free, true, 'Free last bracket segment → free');
    assert.equal(out.details['swe-2[1m]'].free, false, '1M variant is paid, not free');
  });

  it('devin: real-output summary header + footer never become model ids (45 families / e.g. lines)', async () => {
    const mod = await loadCatalogMod();
    // Trimmed excerpt of real `devin models` output (2026-10-30): count header, families, trailing usage hint.
    const real = [
      'Available models (45 families)',
      '',
      'Adaptive (adaptive)',
      '  adaptive                                                                   Adaptive  [$0.5 / 1M Input · $0.1 / 1M Cached input · $2 / 1M Output]',
      '',
      'SWE-2 (swe-2)',
      '  aliases: swe',
      '  swe-2-high                                                                 SWE-2 High  [262K context, Free]',
      '  swe-2-medium-lightning                                                     SWE-2 Medium Lightning  [262K context, $1 / 1M Input · $0.1 / 1M Cached input · $5 / 1M Output]',
      '',
      'Pass a family slug, alias, or model UID to `--model` (e.g. `--model opus`)',
      'or switch models in a session with `/model <name>`.',
    ].join('\n');
    const out = mod.parseDevinModels(real);
    for (const id of [...out.live, ...out.aliases]) {
      assert.ok(!/\s/.test(id), `id must not contain whitespace: ${JSON.stringify(id)}`);
      assert.ok(!/^\d+ families$/.test(id), `summary line leaked: ${id}`);
    }
    assert.ok(out.live.includes('adaptive'), 'adaptive is a genuine variant id');
    assert.ok(out.live.includes('swe'), 'swe is a genuine alias');
    assert.ok(out.live.includes('swe-2-high') && out.live.includes('swe-2-medium-lightning'));
    assert.equal(out.details['swe-2-high'].free, true);
  });

  it('dynamic workers: every default (zclaude resolver cache, claude settings) is a live row', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('zclaude', undefined), worker('claude', undefined), worker('agy', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const catalogPath = join(home, 'model-catalog.json');
    // Previous catalog with agy from a prior run (probe failed, so stale cached lineup is used)
    const previous = {
      version: 1,
      generatedAt: new Date(NOW - 86_400_000).toISOString(),
      workers: { agy: { live: ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low'], source: 'live probe', probed: true } },
      deprecated: {},
    };
    await writeFile(catalogPath, JSON.stringify(previous, null, 2), 'utf8');
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, { probe: async () => null }));
    let checked = 0;
    for (const name of ['zclaude', 'claude', 'agy']) {
      const e = catalog.workers[name];
      assert.ok(e, `${name} present`);
      if (e.default) {
        checked++;
        assert.ok(e.live.includes(e.default), `${name} default ${e.default} must be in live ${JSON.stringify(e.live)}`);
      }
    }
    // zclaude and claude resolve dynamically and carry defaults.
    // agy is a probe worker; without a successful probe, no default is set.
    assert.ok(checked >= 2, 'at least two dynamic entries carry a default');
    assert.equal(catalog.workers['zclaude'].default, 'glm-5.4[1m]');
  });

  it('codex probe: live ids parsed from JSON, no hardcoded default', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('codex', undefined)]);
    // Write a temp codex config with `model = "..."`.
    await mkdir(join(home, '.codex'), { recursive: true });
    await writeFile(join(home, '.codex', 'config.toml'), 'model = "gpt-5.6-terra"\n', 'utf8');
    const codexJson = JSON.stringify({
      models: [
        { slug: 'o3', display_name: 'o3', visibility: 'list', priority: 1 },
        { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6', visibility: 'list', priority: 10 },
        { slug: 'gpt-5-terra', display_name: 'GPT-5', visibility: 'hidden', priority: 5 },
      ],
    });
    const catalog = await mod.buildModelCatalog({
      now: NOW,
      probe: async (cli: string) => (cli === 'codex' ? codexJson : null),
      codexConfigPath: join(home, '.codex', 'config.toml'),
      codexModelsCachePath: join(home, 'no-codex-cache.json'),
    });
    const c = catalog.workers['codex'];
    assert.equal(c.probed, true, 'codex is a probe worker');
    assert.deepEqual(c.live, ['o3', 'gpt-5.6-terra'], 'only list-visibility, priority-sorted');
    assert.equal(c.default, 'gpt-5.6-terra', 'codex default comes from config.toml when the probe lists it');
  });

  it('codex probe: no default written even when config has no model key', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('codex', undefined)]);
    // Point codexConfigPath at a non-existent file so a config-derived default
    // would be impossible; the probe worker must still write no default.
    const catalog = await mod.buildModelCatalog({
      now: NOW,
      probe: async (cli: string) => (cli === 'codex' ? JSON.stringify({ models: [{ slug: 'o3', display_name: 'o3', visibility: 'list', priority: 1 }] }) : null),
      codexConfigPath: join(home, '.codex', 'does-not-exist.toml'),
      codexModelsCachePath: join(home, 'no-codex-cache.json'),
    });
    const c = catalog.workers['codex'];
    assert.equal(c.probed, true);
    assert.deepEqual(c.live, ['o3']);
    assert.equal(c.default, undefined, 'probe worker writes no default');
  });

  it('devin probe: live ids parsed from family headers, [1m] variant kept, probed=true, no hardcoded default', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('devin', [])]);
    const devinOut = [
      'SWE 2 (swe-2)',
      '  swe-2        SWE 2      [262K context, Free]',
      '  swe-2-max    SWE 2 Max  [262K context, $3/M]',
      '  swe-2[1m]    SWE 2 1M   [1M context, $1/M]',
    ].join('\n');
    const catalog = await mod.buildModelCatalog({
      now: NOW,
      probe: async (cli: string) => (cli === 'devin' ? devinOut : null),
    });
    const d = catalog.workers['devin'];
    assert.equal(d.probed, true);
    assert.deepEqual(d.live, ['swe-2', 'swe-2-max', 'swe-2[1m]'], '[1m] variant kept as a live id');
    assert.equal(d.default, undefined, 'devin has no hardcoded default');
  });

  it('a failed codex probe falls back to the stale cached entry', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('codex', undefined)]);
    const catalogPath = join(home, 'model-catalog.json');
    const previous = {
      version: 1,
      generatedAt: new Date(NOW - 86_400_000).toISOString(),
      workers: { codex: { live: ['old-codex-model'], source: 'live probe', probed: true } },
      deprecated: {},
    };
    await writeFile(catalogPath, JSON.stringify(previous, null, 2), 'utf8');
    const catalog = await mod.buildModelCatalog({ now: NOW, probe: async () => null });
    const c = catalog.workers['codex'];
    assert.deepEqual(c.live, ['old-codex-model'], 'stale cached lineup kept');
    assert.equal(c.probed, false);
    assert.ok(c.note, 'fallback carries a note');
  });
});

// ---------------------------------------------------------------------------
// Deprecated derivation from observed run metadata
// ---------------------------------------------------------------------------

describe('observed-model deprecation', () => {
  it('an observed-only model id absent from the live set is deprecated with lastSource observed', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [
      worker('zclaude', ['glm-5.3', 'glm-5.3[1m]', 'glm-4.7', 'glm-5-turbo', 'fable', 'opus', 'sonnet', 'haiku']),
    ]);
    // A run from yesterday that used a model nowhere declared today.
    const skillDir = join(home, 'logs', 'daily-brief');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, '20260106-120000-ab12cd.meta'),
      JSON.stringify({ worker: 'zclaude', extraArgs: ['--model', 'glm-4.6v'] }),
      'utf8',
    );
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures));
    const dep = catalog.deprecated['zclaude']['glm-4.6v'];
    assert.ok(dep, 'observed-only id deprecated');
    assert.equal(dep.lastSource, 'observed');
  });

  it('a declared value takes precedence over observed for lastSource', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('zclaude', ['glm-5.3', 'glm-4.7'])]);
    const skillDir = join(home, 'logs', 'daily-brief');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, '20260106-120000-ab12cd.meta'),
      JSON.stringify({ worker: 'zclaude', extraArgs: ['--model', 'glm-4.7'] }),
      'utf8',
    );
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures));
    assert.equal(catalog.deprecated['zclaude']['glm-4.7'].lastSource, 'declared');
  });

  it('a live model id is never deprecated even when observed', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('zclaude', ['glm-5.3', 'glm-4.7'])]);
    const skillDir = join(home, 'logs', 'daily-brief');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, '20260106-120000-ab12cd.meta'),
      JSON.stringify({ worker: 'zclaude', extraArgs: ['--model', 'glm-5.3'] }),
      'utf8',
    );
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures));
    assert.equal(catalog.deprecated['zclaude']['glm-5.3'], undefined);
  });
});

// ---------------------------------------------------------------------------
// Output shape + job run
// ---------------------------------------------------------------------------

describe('output + job run', () => {
  it('the written file is version 1 with an ISO generatedAt and per-worker counts in the result', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('kgzclaude', ['glm-5.3-flash'])]);
    const job = findJob('cli-model-catalog');
    assert.ok(job, 'registered job needed for the run test');
    const result = await job!.run(ctx());
    const raw = await readFile(join(home, 'model-catalog.json'), 'utf8');
    const file = JSON.parse(raw) as { version: number; generatedAt: string; workers: Record<string, unknown> };
    assert.equal(file.version, 1);
    assert.equal(file.generatedAt, new Date(NOW).toISOString());
    assert.ok(file.workers['kgzclaude']);
    assert.equal(result.touched, 1, 'one worker catalogued');
    assert.deepEqual(result.detail?.counts, { kgzclaude: { live: 1, deprecated: 0 } });
  });

  it('run 2 keeps the previous catalogue beside the new one (generatedAt from run 1)', async () => {
    await loadCatalogMod();
    await createTempConfig(home, [worker('kgzclaude', ['glm-5.3-flash'])]);
    const t1 = NOW;
    const t2 = NOW + 60_000;
    const job = findJob('cli-model-catalog');
    assert.ok(job, 'registered job needed for the run test');
    await job.run(ctx(t1));
    await job.run(ctx(t2));
    const live = JSON.parse(await readFile(join(home, 'model-catalog.json'), 'utf8')) as { generatedAt: string };
    const previous = JSON.parse(await readFile(join(home, 'model-catalog.previous.json'), 'utf8')) as { generatedAt: string };
    assert.equal(previous.generatedAt, new Date(t1).toISOString(), 'previous file is run 1\'s output');
    assert.equal(live.generatedAt, new Date(t2).toISOString(), 'live file is run 2\'s output');
  });

  it('a missing config fails soft: empty catalog, no throw, skipped noted', async () => {
    const mod = await loadCatalogMod();
    const catalog = await mod.buildModelCatalog({ now: NOW });
    assert.deepEqual(catalog.workers, {});
    const result = await findJob('cli-model-catalog')!.run(ctx());
    assert.ok(Array.isArray((result.detail as Record<string, unknown>)?.skipped));
  });

  it('a single worker resolving to nothing never throws the whole pass (per-CLI tolerance)', async () => {
    const mod = await loadCatalogMod();
    // Malformed tunables block for one worker; a healthy one beside it.
    await createTempConfig(home, [
      { name: 'broken', tunables: { model: 'not-an-object' } },
      worker('kgqclaude', ['qwen3.8-27b']),
    ]);
    const catalog = await mod.buildModelCatalog({ now: NOW });
    assert.ok(catalog.workers['kgqclaude'], 'healthy worker still catalogued');
    assert.equal(catalog.workers['broken'], undefined);
  });
});

// ---------------------------------------------------------------------------
// default field handling (WP-1, Q2): static catalog workers carry a `default`,
// probe and declared-only workers do not.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// uncapabilityed flagging (model-capability-SOT WP-4, 2026-10-27): live ids
// with no capabilities entry in the runtime overlay AND no shipped seed card
// are listed in the build's detail — they degrade safely and need authoring.
// ---------------------------------------------------------------------------

describe('uncapabilityed flagging', () => {
  it('a live id absent from the runtime file AND the shipped seed is flagged', async () => {
    const mod = await loadCatalogMod();
    // temp PA_HOME has no model-capabilities.json (runtime is null);
    // 'glm-6-new' has no shipped seed card.
    await createTempConfig(home, [worker('newcli', ['glm-6-new'])]);
    const { detail } = await mod.buildModelCatalogDetailed({ now: NOW, probe: async () => null });
    assert.ok(detail.uncapabilityed.includes('glm-6-new'), 'uncapabilityed live id is flagged');
  });

  it('a live id that IS in the shipped seed is NOT flagged', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('newcli', ['glm-5.3'])]);
    const { detail } = await mod.buildModelCatalogDetailed({ now: NOW, probe: async () => null });
    assert.equal(detail.uncapabilityed.includes('glm-5.3'), false, 'seed-covered live id is not flagged');
  });

  it('a live id covered only by the runtime overlay is NOT flagged', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('newcli', ['glm-6-new'])]);
    await writeFile(
      join(home, 'model-capabilities.json'),
      JSON.stringify({
        version: 1,
        models: {
          'glm-6-new': {
            aliases: [], strengths: { agentic: 0.5 }, latency: 'medium',
            quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-27',
          },
        },
      }),
      'utf8',
    );
    const { detail } = await mod.buildModelCatalogDetailed({ now: NOW, probe: async () => null });
    assert.equal(detail.uncapabilityed.includes('glm-6-new'), false, 'overlay-covered live id is not flagged');
  });

  it('the job run detail carries uncapabilityed alongside counts and skipped', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('newcli', ['glm-6-new'])]);
    const job = findJob('cli-model-catalog');
    assert.ok(job, 'registered job needed for the run test');
    const result = await job!.run(ctx());
    const detail = result.detail as Record<string, unknown>;
    assert.ok(Array.isArray(detail.uncapabilityed), 'detail.uncapabilityed is a list');
    assert.ok((detail.uncapabilityed as string[]).includes('glm-6-new'));
    assert.ok(detail.counts, 'counts preserved');
    assert.ok(Array.isArray(detail.skipped), 'skipped preserved');
  });
});

describe('default field handling', () => {
  it('dynamic workers write the Q2 default values', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [
      worker('zclaude', ['glm-5.3']),
      worker('claude', undefined),
      worker('agy', ['gemini-3.8-flash-high']),
      worker('custom-pool', ['claude-sonnet-4-6']),
    ]);
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      probe: async (cli: string | undefined) => cli === 'agy' ? readFileSync(AGY_MODELS_FIXTURE, 'utf8') : null,
    }));
    assert.equal(catalog.workers['zclaude'].default, 'glm-5.4[1m]');
    assert.equal(catalog.workers['claude'].default, 'opus');
    assert.equal(catalog.workers['agy'].default, undefined, 'agy has no hardcoded default');
    assert.equal(catalog.workers['custom-pool'].default, undefined, 'config-declared worker has no static default');
  });

  it('codex and devin probe workers write no default', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('codex', undefined), worker('devin', [])]);
    await mkdir(join(home, '.codex'), { recursive: true });
    await writeFile(join(home, '.codex', 'config.toml'), 'model = "gpt-5.6-terra"\n', 'utf8');
    const catalog = await mod.buildModelCatalog({
      now: NOW,
      // Real-shaped probe output: a parse that yields no ids is a FAILED probe
      // (2026-11-15), so bare id lines would leave both workers out entirely.
      probe: async (cli: string) => (cli === 'codex'
        ? JSON.stringify({ models: [{ slug: 'o3', display_name: 'o3', visibility: 'list', priority: 1 }, { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6', visibility: 'list', priority: 2 }] })
        : cli === 'devin' ? 'SWE 2 (swe-2)\n  swe-2        SWE 2      [262K context, Free]\n' : null),
      codexConfigPath: join(home, '.codex', 'config.toml'),
      codexModelsCachePath: join(home, 'no-codex-cache.json'),
    });
    assert.equal(catalog.workers['codex'].default, 'gpt-5.6-terra', 'codex default comes from its config when listed');
    assert.equal(catalog.workers['devin'].default, undefined, 'devin probe worker has no default');
  });

  it('probe workers write no default', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('opencode', undefined), worker('kilo', undefined)]);
    const catalog = await mod.buildModelCatalog({
      now: NOW,
      probe: async (cli: string) => (cli === 'opencode' ? 'opencode/foo\n' : cli === 'kilo' ? '~kilo/bar\n' : null),
      modelsDevFetch: async () => null,
    });
    assert.equal(catalog.workers['opencode'].default, undefined, 'probe worker has no default');
    assert.equal(catalog.workers['kilo'].default, undefined, 'probe worker has no default');
  });

  it('declared-only (config values) workers write no default', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('kgzclaude', ['glm-5.3-flash'])]);
    const catalog = await mod.buildModelCatalog({ now: NOW });
    assert.equal(catalog.workers['kgzclaude'].default, undefined, 'declared-only worker has no default');
  });
});

// ---------------------------------------------------------------------------
// RC1 (2026-11-11): `devin models list --format json` pricing ingestion.
// The JSON probe carries exact per-model pricing (cost_tier / cost_summary)
// and token limits the plain-text probe throws away. Non-JSON stdout (CLI
// ignoring `--format`) still falls back to the text parser, unchanged.
// ---------------------------------------------------------------------------

/** Fixture JSON (brief RC1 §Tests; " · " separators are U+00B7). */
const DEVIN_JSON_FIXTURE = JSON.stringify({
  families: [
    {
      family_label: 'Adaptive',
      family_uid: 'Adaptive',
      slug: 'adaptive',
      aliases: [],
      variants: [
        {
          model_uid: 'adaptive',
          label: 'Adaptive',
          description: 'Automatically balances quality and cost',
          cost_summary: '$0.5 / 1M Input · $0.1 / 1M Cached input · $2 / 1M Output',
          is_new: false,
          is_beta: false,
        },
      ],
    },
    {
      family_label: 'SWE-2',
      family_uid: 'swe-2',
      slug: 'swe-2',
      aliases: ['swe'],
      variants: [
        {
          model_uid: 'swe-2-high',
          label: 'SWE-2 High',
          max_context_tokens: 262000,
          max_output_tokens: 128000,
          cost_tier: 'Free',
          is_new: false,
          is_beta: false,
        },
        {
          model_uid: 'swe-2-medium-lightning',
          label: 'SWE-2 Medium Lightning',
          max_context_tokens: 262144,
          max_output_tokens: 128000,
          cost_tier: 'High cost',
          cost_summary: '$1 / 1M Input · $0.1 / 1M Cached input · $5 / 1M Output',
          is_new: false,
          is_beta: false,
        },
      ],
    },
  ],
});

describe('devin JSON probe (RC1, 2026-11-11)', () => {
  it('T1 parseDevinModelsJson: live/aliases/aliasTargets match the text-parser semantics', async () => {
    const mod = await loadCatalogMod();
    const parseJson = mod['parseDevinModelsJson'];
    assert.equal(typeof parseJson, 'function', 'parseDevinModelsJson must be exported');
    const out = parseJson(DEVIN_JSON_FIXTURE);
    assert.deepEqual([...out.live].sort(), ['adaptive', 'swe', 'swe-2', 'swe-2-high', 'swe-2-medium-lightning'], 'live = variant uids + family slugs + alias words');
    assert.deepEqual([...out.aliases].sort(), ['swe', 'swe-2'], 'aliases = slugs + alias words, minus the single-variant-name exception');
    assert.equal(out.aliasTargets['adaptive'], undefined, 'single-variant family whose uid equals the slug: the name is a variant, not an alias');
    assert.deepEqual(out.aliasTargets['swe-2'], ['swe-2-high', 'swe-2-medium-lightning']);
    assert.deepEqual(out.aliasTargets['swe'], ['swe-2-high', 'swe-2-medium-lightning']);
  });

  it('T2 parseDevinModelsJson: pricing details parsed exactly; Free zeros; no invented costTier', async () => {
    const mod = await loadCatalogMod();
    const out = mod['parseDevinModelsJson'](DEVIN_JSON_FIXTURE);
    assert.deepEqual(
      out.details['swe-2-high'],
      { label: 'SWE-2 High', family: 'SWE-2', free: true, costTier: 'Free', inputPerM: 0, cachedInputPerM: 0, outputPerM: 0, maxContextTokens: 262000, maxOutputTokens: 128000 },
      'free variant: zero rates, tier + token limits kept',
    );
    const med = out.details['swe-2-medium-lightning'];
    assert.equal(med.free, false);
    assert.equal(med.costTier, 'High cost');
    assert.equal(med.inputPerM, 1);
    assert.equal(med.cachedInputPerM, 0.1);
    assert.equal(med.outputPerM, 5);
    const adaptive = out.details['adaptive'];
    assert.equal(adaptive.free, false);
    assert.equal(adaptive.inputPerM, 0.5);
    assert.equal(adaptive.cachedInputPerM, 0.1);
    assert.equal(adaptive.outputPerM, 2);
    assert.equal('costTier' in adaptive, false, 'no cost_tier ⇒ no costTier key');
  });

  it('T3 parseDevinModelsJson: unparseable paid cost_summary ⇒ no invented rate fields', async () => {
    const mod = await loadCatalogMod();
    const fixture = JSON.stringify({
      families: [
        {
          family_label: 'F',
          family_uid: 'f',
          slug: 'f',
          aliases: [],
          variants: [{ model_uid: 'f-1', label: 'F One', cost_tier: 'High cost', cost_summary: 'pricing unavailable' }],
        },
      ],
    });
    const out = mod['parseDevinModelsJson'](fixture);
    const d = out.details['f-1'];
    assert.equal(d.free, false);
    assert.equal(d.costTier, 'High cost');
    assert.equal('inputPerM' in d, false, 'no invented inputPerM');
    assert.equal('cachedInputPerM' in d, false, 'no invented cachedInputPerM');
    assert.equal('outputPerM' in d, false, 'no invented outputPerM');
  });

  it('T4 fallback: non-JSON devin stdout still parses via the text parser', async () => {
    const mod = await loadCatalogMod();
    const out = mod.parseProbeStdout('Available models (2 families)\n\nAdaptive (adaptive)\n  adaptive  Adaptive  [Variable, $0.5 / 1M Input]', 'devin');
    assert.ok(out.live.includes('adaptive'), 'text-parser output: adaptive is live');
  });

  it('T5 probe args: devin probes `models list --format json`', async () => {
    const mod = await loadCatalogMod();
    assert.deepEqual(mod['PROBED_CLIS']['devin'].args, ['models', 'list', '--format', 'json']);
  });
});

// ---------------------------------------------------------------------------
// 2026-11-28: dynamic classes (resolver-cache / settings) + z.ai credit ingestion
// ---------------------------------------------------------------------------

describe('zclaude resolver-cache class', () => {
  const previousZclaude = {
    version: 1,
    generatedAt: new Date(NOW - 86_400_000).toISOString(),
    workers: {
      zclaude: {
        live: ['glm-5.4[1m]', 'glm-5.3-flash[1m]'],
        source: 'zclaude resolver cache',
        probed: false,
        default: 'glm-5.4[1m]',
        aliases: ['glm-5.4', 'glm-5.3-flash', 'fable', 'opus', 'sonnet', 'haiku'],
        details: { 'glm-5.4[1m]': { credits: { input: 4.6, cachedInput: 1.1, output: 16 } } },
      },
    },
    deprecated: {},
  };

  it('corrupt cache ({flagship:5}) carries the previous lineup, aliases, details and default', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('zclaude', ['glm-5.4'])]);
    const fixtures = await writeDynamicFixtures(home);
    await writeFile(fixtures.cachePath, JSON.stringify({ flagship: 5 }), 'utf8');
    await writeFile(join(home, 'model-catalog.json'), JSON.stringify(previousZclaude), 'utf8');
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures));
    const z = catalog.workers['zclaude'];
    assert.deepEqual(z.live, previousZclaude.workers.zclaude.live, 'stale live lineup carried, never empty');
    assert.deepEqual(z.aliases, previousZclaude.workers.zclaude.aliases);
    // Brief 05: the carried facts survive verbatim; the final relative-cost
    // pass may now also add a ratio (old z.ai-branch location pinned its absence).
    assert.deepEqual(
      z.details!['glm-5.4[1m]'].credits,
      previousZclaude.workers.zclaude.details['glm-5.4[1m]'].credits,
    );
    assert.equal(z.default, 'glm-5.4[1m]');
    assert.ok(z.note, 'fallback carries a note');
    assert.ok(z.source.includes('resolver cache unreadable'), 'source explains the fallback');
  });

  it('missing cache file carries the previous lineup', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('zclaude', ['glm-5.4'])]);
    const fixtures = await writeDynamicFixtures(home);
    await writeFile(join(home, 'model-catalog.json'), JSON.stringify(previousZclaude), 'utf8');
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      zclaudeCachePath: join(home, 'no-such-resolver-cache.json'),
    }));
    const z = catalog.workers['zclaude'];
    assert.deepEqual(z.live, previousZclaude.workers.zclaude.live);
    assert.equal(z.probed, false);
    assert.ok(z.note);
    assert.ok(z.source.includes('resolver cache unreadable'));
  });

  it('corrupt cache with NO previous catalog falls through to declared config values', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('zclaude', ['glm-5.3-flash'])]);
    const fixtures = await writeDynamicFixtures(home);
    await writeFile(fixtures.cachePath, '{ not json', 'utf8');
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures));
    const z = catalog.workers['zclaude'];
    assert.deepEqual(z.live, ['glm-5.3-flash'], 'declared values, verbatim');
    assert.ok(z.source.includes('config values (unverified lineup)'));
    assert.equal(z.default, undefined, 'no invented default');
  });

  it('a cache older than 7d is still served, with an explicit note', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('zclaude', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const staleChecked = Math.floor(NOW / 1000) - 8 * 24 * 60 * 60;
    await writeFile(fixtures.cachePath, JSON.stringify({ ...RESOLVER_CACHE_FIXTURE, checked: staleChecked }), 'utf8');
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures));
    const z = catalog.workers['zclaude'];
    assert.deepEqual(z.live, ['glm-5.4[1m]', 'glm-5.3-flash[1m]'], 'stale-but-present cache still serves the lineup');
    assert.equal(z.note, 'resolver cache older than 7d');
    assert.ok(z.source.includes(new Date(staleChecked * 1000).toISOString()));
  });
});

describe('z.ai credit ingestion (devpack overview multiplier table)', () => {
  it('parses the REAL table snapshot: absolute credits, LAST-number strikethrough, off-peak, peak UTC, relative cost', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('zclaude', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      zaiDocsFetch: async () => ZAI_DOCS_FIXTURE,
    }));
    const z = catalog.workers['zclaude'];
    assert.deepEqual(z.live, ['glm-5.4[1m]', 'glm-5.3-flash[1m]'], 'pricing never changes the lineup');
    assert.equal(z.default, 'glm-5.4[1m]');
    assert.deepEqual(z.details!['glm-5.4[1m]'].credits, { input: 4.6, cachedInput: 1.1, output: 16 });
    assert.deepEqual(z.details!['glm-5.3'].credits, { input: 6.9, cachedInput: 1.7, output: 24 });
    // Discrimination: a FIRST-number parser would yield 2.3 / 0.56 / 8 and fail here.
    assert.deepEqual(z.details!['glm-5.3-flash'].credits, { input: 1.15, cachedInput: 0.28, output: 4 });
    assert.deepEqual(z.details!['glm-5.3-flash[1m]'].credits, { input: 1.15, cachedInput: 0.28, output: 4 }, 'credits land on the live [1m] row too');
    for (const nonModelId of ['Web Search', 'Web Reader', 'Zread', 'web-search', 'web-reader', 'zread']) {
      assert.equal(z.details![nonModelId], undefined, `no details row for ${nonModelId}`);
    }
    assert.equal(z.details!['glm-5.4[1m]'].offPeakFactor, 0.5);
    assert.equal(z.details!['glm-5.4[1m]'].peakWindowUtc, 'Mon-Fri 06:00-10:00', 'UTC+8 14:00-18:00 → UTC 06:00-10:00');
    assert.equal(z.details!['glm-5.4[1m]'].relativeCost, 1.0);
    assert.equal(z.details!['glm-5.3'].relativeCost, 1.5);
    assert.equal(z.details!['glm-5.3-flash'].relativeCost, 0.25);
    assert.equal(z.details!['glm-5.3-flash[1m]'].relativeCost, 0.25);
  });

  it('fetch failure and a table-less body omit ALL pricing fields and record nothing in skipped', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('zclaude', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    for (const body of [null, '<html><body>no multiplier table here</body></html>']) {
      const { file, skipped } = await mod.buildModelCatalogDetailed(fixtureOpts(fixtures, {
        zaiDocsFetch: async () => body,
      }));
      const z = file.workers['zclaude'];
      assert.deepEqual(z.live, ['glm-5.4[1m]', 'glm-5.3-flash[1m]'], 'lineup survives pricing failure');
      assert.equal(skipped.length, 0, 'a pricing failure is never a skipped worker');
      for (const details of Object.values(z.details ?? {})) {
        const d = details as Record<string, unknown>;
        assert.equal('credits' in d, false, 'no credits on pricing failure');
        assert.equal('offPeakFactor' in d, false, 'no offPeakFactor on pricing failure');
        assert.equal('peakWindowUtc' in d, false, 'no peakWindowUtc on pricing failure');
        assert.equal('relativeCost' in d, false, 'no relativeCost on pricing failure');
      }
    }
  });
});

describe('claude settings-dynamic class fallbacks', () => {
  it('unreadable settings.json carries the previous entry with aliases, details and default', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const previous = {
      version: 1,
      generatedAt: new Date(NOW - 86_400_000).toISOString(),
      workers: {
        claude: {
          live: ['opus', 'claude-opus-5'],
          source: 'settings.json read',
          probed: false,
          default: 'opus',
          aliases: ['fable'],
          details: { opus: { label: 'Opus' } },
        },
      },
      deprecated: {},
    };
    await writeFile(join(home, 'model-catalog.json'), JSON.stringify(previous), 'utf8');
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      claudeSettingsPath: join(home, 'no-such-settings.json'),
    }));
    const c = catalog.workers['claude'];
    assert.deepEqual(c.live, ['opus', 'claude-opus-5'], 'previous lineup carried');
    assert.deepEqual(c.aliases, ['fable']);
    assert.deepEqual(c.details, { opus: { label: 'Opus' } });
    assert.equal(c.default, 'opus');
    assert.ok(c.note);
    // Brief 04: with the (empty) CLI catalog unreadable, the previous-catalog
    // carry fires before the settings.json fallback and names that reason.
    assert.ok(c.source.includes('Claude Code model catalog unreadable'));
  });

  // F2 (2026-12-04): the seam test — the REAL writer's output through the REAL
  // classifier. A build where every probe failed carries the previous lineups
  // (source starts with 'stale cached lineup') yet still writes a fresh
  // generatedAt; only the content-health signal can see that the run produced
  // nothing usable.
  it('content health: an all-probes-failed build is unusable; one live probe makes it ok', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('agy', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const previous = {
      version: 1,
      generatedAt: new Date(NOW - 86_400_000).toISOString(),
      workers: {
        agy: {
          live: ['gemini-3.8-flash-high', 'claude-sonnet-4-6'],
          source: 'live probe: agy models (2026-12-03T00:00:00.000Z)',
          probed: true,
        },
      },
      deprecated: {},
    };
    await writeFile(join(home, 'model-catalog.json'), JSON.stringify(previous), 'utf8');

    const failed = await mod.buildModelCatalogDetailed(fixtureOpts(fixtures, {
      probe: async () => null,
    }));
    const carriedAgy = failed.file.workers['agy'];
    assert.ok(carriedAgy, 'the failed probe still writes the agy row (carried lineup)');
    assert.ok(carriedAgy.source.startsWith('stale cached lineup'), `carried source: ${carriedAgy.source}`);
    assert.deepEqual(carriedAgy.live, ['gemini-3.8-flash-high', 'claude-sonnet-4-6'], 'previous lineup carried');
    assert.deepEqual(catalogContentHealth(failed.file), {
      status: 'unusable', fresh: [], stale: ['agy'], unverified: [], broken: [],
    });

    const succeeded = await mod.buildModelCatalogDetailed(fixtureOpts(fixtures, {
      probe: async (cli: string) => (cli === 'agy' ? 'gemini-3.8-flash-high\tGemini 3.8 Flash (High)\n' : null),
    }));
    const probedAgy = succeeded.file.workers['agy'];
    assert.ok(probedAgy.probed, 'the live probe resolved the lineup');
    const health = catalogContentHealth(succeeded.file);
    assert.equal(health.status, 'ok');
    assert.ok(health.fresh.includes('agy'), `fresh workers: ${JSON.stringify(health.fresh)}`);
  });

  it('unreadable settings.json with no previous entry yields ladder-only with an explicit note', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      claudeSettingsPath: join(home, 'no-such-settings.json'),
    }));
    const c = catalog.workers['claude'];
    assert.deepEqual(c.live, ['opus', 'sonnet', 'fable', 'haiku', 'opusplan']);
    assert.equal(c.note, 'settings.json unreadable');
    assert.equal(c.default, 'opus');
    assert.ok(!c.live.includes('bonsai-2-27b'));
  });
});


// ---------------------------------------------------------------------------
// Brief 04 (2026-11-28) — claude CLI model catalog + codex models-cache metadata
// ---------------------------------------------------------------------------

/** Claude Code's own catalog cache, verbatim from the brief fixture. */
const CLAUDE_CATALOG_FIXTURE = String.raw`{
  "version": 2,
  "fetchedAt": 1795859040930,
  "staleAt": 1795862807727,
  "catalog": {
    "surface": "cc",
    "config": {
      "id": "cc",
      "models": [
        {
          "id": "claude-opus-5-5",
          "name": "Opus 5.5",
          "short_name": "Opus",
          "description": "For complex work and everyday tasks",
          "section": "main",
          "capabilities": {
            "compass": true,
            "gsuite_tools": true,
            "mm_images": true,
            "mm_pdf": true,
            "web_search": true
          },
          "thinking": {
            "type": "effort",
            "description": "Higher effort means more thorough responses, but takes longer and uses your limits faster.",
            "effort_options": [
              {
                "id": "low",
                "name": "Low"
              },
              {
                "id": "medium",
                "name": "Medium",
                "badge": {
                  "message": "Recommended",
                  "variant": "neutral"
                }
              },
              {
                "id": "high",
                "name": "High"
              },
              {
                "id": "xhigh",
                "name": "Extra"
              },
              {
                "id": "max",
                "name": "Max",
                "badge": {
                  "message": "3.5× or more usage",
                  "variant": "warning"
                },
                "tooltip": {
                  "content": "Claude thinks longer with Max effort and can consume 3.5× or more usage than Medium."
                }
              }
            ]
          },
          "fast_mode": {
            "type": "toggle",
            "name": "Fast mode",
            "options": [
              {
                "id": "fast",
                "name": "Enable fast mode",
                "selector_label": "Fast"
              },
              {
                "id": "off",
                "name": "Off"
              }
            ]
          },
          "quick_select": true,
          "runtime": {
            "max_input_tokens": 1000000,
            "max_output_tokens": 128000,
            "effort_levels": [
              "low",
              "medium",
              "high",
              "xhigh",
              "max"
            ],
            "default_effort": "medium",
            "capabilities": [
              "compass",
              "gsuite_tools",
              "mm_images",
              "mm_pdf",
              "web_search"
            ],
            "family": "opus",
            "image_limits": {
              "max_width": 2576,
              "max_height": 2576,
              "max_image_tokens": 4784
            }
          },
          "min_claude_code_version": "2.1.280"
        },
        {
          "id": "claude-fable-5-2",
          "name": "Fable 5.2",
          "short_name": "Fable",
          "description": "For your toughest challenges",
          "section": "main",
          "notice": {
            "title": null,
            "text": "Fable is the most capable model and draws down usage much faster than Opus",
            "cta": null,
            "is_dismissible": false,
            "banner_id": "model_usage_banner_subscription"
          },
          "capabilities": {
            "compass": true,
            "gsuite_tools": true,
            "mm_images": true,
            "mm_pdf": true,
            "web_search": true
          },
          "thinking": {
            "type": "effort",
            "description": "Higher effort means more thorough responses, but takes longer and uses your limits faster.",
            "effort_options": [
              {
                "id": "low",
                "name": "Low"
              },
              {
                "id": "medium",
                "name": "Medium",
                "badge": {
                  "message": "Recommended",
                  "variant": "neutral"
                }
              },
              {
                "id": "high",
                "name": "High"
              },
              {
                "id": "xhigh",
                "name": "Extra"
              },
              {
                "id": "max",
                "name": "Max",
                "tooltip": {
                  "content": "May use excessive tokens resulting in long response times and may hit token limits. Use sparingly for the hardest tasks."
                }
              }
            ]
          },
          "fast_mode": {
            "type": "toggle",
            "name": "Fast mode",
            "options": [
              {
                "id": "fast",
                "name": "Enable fast mode",
                "selector_label": "Fast"
              },
              {
                "id": "off",
                "name": "Off"
              }
            ]
          },
          "quick_select": true,
          "runtime": {
            "max_input_tokens": 1000000,
            "max_output_tokens": 128000,
            "default_output_tokens": 128000,
            "effort_levels": [
              "low",
              "medium",
              "high",
              "xhigh",
              "max"
            ],
            "default_effort": "medium",
            "capabilities": [
              "compass",
              "gsuite_tools",
              "mm_images",
              "mm_pdf",
              "org_locked_thinking",
              "per_turn_effort",
              "refusal_fallback",
              "rejects_disabled_thinking",
              "web_search"
            ],
            "family": "fable",
            "image_limits": {
              "max_width": 2576,
              "max_height": 2576,
              "max_image_tokens": 4784
            }
          },
          "min_claude_code_version": "2.1.290"
        },
        {
          "id": "claude-sonnet-5-5",
          "name": "Sonnet 5.5",
          "short_name": "Sonnet",
          "description": "Most efficient for simpler tasks",
          "section": "main",
          "capabilities": {
            "compass": true,
            "gsuite_tools": true,
            "mm_images": true,
            "mm_pdf": true,
            "web_search": true
          },
          "thinking": {
            "type": "effort",
            "description": "Higher effort means more thorough responses, but takes longer and uses your limits faster.",
            "effort_options": [
              {
                "id": "low",
                "name": "Low"
              },
              {
                "id": "medium",
                "name": "Medium",
                "badge": {
                  "message": "Recommended",
                  "variant": "neutral"
                }
              },
              {
                "id": "high",
                "name": "High"
              },
              {
                "id": "xhigh",
                "name": "Extra"
              },
              {
                "id": "max",
                "name": "Max",
                "tooltip": {
                  "content": "May use excessive tokens resulting in long response times and may hit token limits. Use sparingly for the hardest tasks."
                }
              }
            ]
          },
          "quick_select": true,
          "runtime": {
            "max_input_tokens": 1000000,
            "max_output_tokens": 128000,
            "effort_levels": [
              "low",
              "medium",
              "high",
              "xhigh",
              "max"
            ],
            "default_effort": "medium",
            "capabilities": [
              "compass",
              "gsuite_tools",
              "mm_images",
              "mm_pdf",
              "web_search"
            ],
            "family": "sonnet",
            "image_limits": {
              "max_width": 2576,
              "max_height": 2576,
              "max_image_tokens": 4784
            }
          }
        },
        {
          "id": "claude-haiku-4-5-20251001",
          "name": "Haiku 4.5",
          "short_name": "Haiku",
          "section": "overflow",
          "capabilities": {
            "compass": true,
            "gsuite_tools": true,
            "mm_images": true,
            "mm_pdf": true,
            "web_search": true
          },
          "thinking": {
            "type": "none"
          },
          "runtime": {
            "max_input_tokens": 200000,
            "max_output_tokens": 64000,
            "capabilities": [
              "compass",
              "gsuite_tools",
              "mm_images",
              "mm_pdf",
              "web_search"
            ],
            "family": "haiku",
            "image_limits": {
              "max_width": 1568,
              "max_height": 1568,
              "max_image_tokens": 1568
            }
          },
          "auto_permission_mode": "unavailable",
          "auto_permission_mode_note": "Requires Claude 4.6 or newer"
        }
      ],
      "provider_alias_targets": {
        "fable": {
          "default": "claude-fable-5-2",
          "per_provider": {
            "gateway": "claude-fable-5"
          }
        },
        "haiku": {
          "default": "claude-haiku-5-5"
        },
        "opus": {
          "default": "claude-opus-5-5",
          "per_provider": {
            "anthropic_aws": "claude-opus-5-5",
            "bedrock": "claude-opus-5-5",
            "foundry": "claude-opus-4-6",
            "gateway": "claude-opus-4-7",
            "mantle": "claude-opus-5-5",
            "vertex": "claude-opus-5-5"
          }
        },
        "sonnet": {
          "default": "claude-sonnet-5-5",
          "per_provider": {
            "anthropic_aws": "claude-sonnet-4-6",
            "gateway": "claude-sonnet-4-6"
          }
        }
      },
      "settings_vocabulary": {
        "create_mode": {
          "default": 1
        },
        "effort_level": {
          "high": 3,
          "low": 1,
          "max": 5,
          "medium": 2,
          "xhigh": 4
        },
        "thinking_mode": {
          "auto": 2,
          "extended": 1,
          "off": 3
        }
      }
    },
    "state": {
      "id": "cc",
      "model": "claude-opus-5-5",
      "selection_source": "user_setting",
      "thinking": {
        "type": "effort",
        "effort": "medium"
      },
      "thinking_by_model": [
        {
          "id": "claude-fable-5-2",
          "thinking": {
            "type": "effort",
            "effort": "medium"
          }
        },
        {
          "id": "claude-opus-5-5",
          "thinking": {
            "type": "effort",
            "effort": "medium"
          }
        },
        {
          "id": "claude-sonnet-5-5",
          "thinking": {
            "type": "effort",
            "effort": "medium"
          }
        },
        {
          "id": "claude-haiku-5-5",
          "thinking": {
            "type": "effort",
            "effort": "medium"
          }
        },
        {
          "id": "claude-fable-5-1",
          "thinking": {
            "type": "effort",
            "effort": "high"
          }
        },
        {
          "id": "claude-fable-5",
          "thinking": {
            "type": "effort",
            "effort": "high"
          }
        },
        {
          "id": "claude-opus-5",
          "thinking": {
            "type": "effort",
            "effort": "high"
          }
        },
        {
          "id": "claude-opus-4-8",
          "thinking": {
            "type": "effort",
            "effort": "high"
          }
        },
        {
          "id": "claude-opus-4-7",
          "thinking": {
            "type": "effort",
            "effort": "xhigh"
          }
        },
        {
          "id": "claude-opus-4-6",
          "thinking": {
            "type": "effort",
            "effort": "high"
          }
        },
        {
          "id": "claude-sonnet-5",
          "thinking": {
            "type": "effort",
            "effort": "high"
          }
        },
        {
          "id": "claude-sonnet-4-6",
          "thinking": {
            "type": "effort",
            "effort": "high"
          }
        }
      ]
    }
  }
}
`;
/** Codex models_cache.json, verbatim from the brief fixture. */
const CODEX_CACHE_FIXTURE = String.raw`{
  "fetched_at": "2026-11-28T12:49:13.775030Z",
  "etag": "W/\"a82fffcbec032ec338a8d3400e58a18f\"",
  "client_version": "0.154.0",
  "models": [
    {
      "slug": "gpt-reserve",
      "display_name": "GPT-Reserve",
      "description": "<shortened>",
      "default_reasoning_level": "medium",
      "supported_reasoning_levels": [
        {
          "effort": "low",
          "description": "Fast responses with lighter reasoning"
        },
        {
          "effort": "medium",
          "description": "Balances speed and reasoning depth for everyday tasks"
        },
        {
          "effort": "high",
          "description": "Greater reasoning depth for complex problems"
        },
        {
          "effort": "xhigh",
          "description": "Extra high reasoning depth for complex problems"
        },
        {
          "effort": "max",
          "description": "Maximum reasoning depth for the hardest problems"
        }
      ],
      "shell_type": "unified_exec",
      "visibility": "hide",
      "supported_in_api": true,
      "priority": 1,
      "additional_speed_tiers": [],
      "service_tiers": [],
      "availability_nux": null,
      "upgrade": null,
      "model_messages": {
        "instructions_template": "<shortened>",
        "instructions_variables": "<shortened>",
        "approvals": "<shortened>",
        "collaboration_modes": "<shortened>",
        "auto_review": "<shortened>",
        "permissions": "<shortened>",
        "multi_agent": "<shortened>",
        "token_budget": "<shortened>"
      },
      "include_skills_usage_instructions": false,
      "include_plugin_usage_instructions": true,
      "include_apps_usage_instructions": true,
      "default_reasoning_summary": "none",
      "support_verbosity": true,
      "default_verbosity": "low",
      "apply_patch_tool_type": "freeform",
      "web_search_tool_type": "text_and_image",
      "truncation_policy": {
        "mode": "tokens",
        "limit": 10000
      },
      "supports_image_detail_original": true,
      "context_window": 272000,
      "max_context_window": 872000,
      "comp_hash": "3000",
      "effective_context_window_percent": 95,
      "experimental_supported_tools": [],
      "input_modalities": [
        "text",
        "image"
      ],
      "supports_search_tool": true,
      "supports_experimental_context": false,
      "use_responses_lite": true,
      "node_repl_auto_review_required": false,
      "node_repl_disabled": false,
      "tool_mode": "code_mode_only",
      "multi_agent_version": "v1"
    },
    {
      "slug": "gpt-5.6-terra",
      "display_name": "GPT-5.6-Terra",
      "description": "<shortened>",
      "default_reasoning_level": "medium",
      "supported_reasoning_levels": [
        {
          "effort": "low",
          "description": "Fast responses with lighter reasoning"
        },
        {
          "effort": "medium",
          "description": "Balances speed and reasoning depth for everyday tasks"
        },
        {
          "effort": "high",
          "description": "Greater reasoning depth for complex problems"
        },
        {
          "effort": "xhigh",
          "description": "Extra high reasoning depth for complex problems"
        },
        {
          "effort": "max",
          "description": "Maximum reasoning depth for the hardest problems"
        },
        {
          "effort": "ultra",
          "description": "Maximum reasoning with automatic task delegation"
        }
      ],
      "shell_type": "unified_exec",
      "visibility": "list",
      "supported_in_api": true,
      "priority": 2,
      "additional_speed_tiers": [],
      "service_tiers": [],
      "availability_nux": null,
      "upgrade": null,
      "model_messages": {
        "instructions_template": "<shortened>",
        "instructions_variables": "<shortened>",
        "approvals": "<shortened>",
        "collaboration_modes": "<shortened>",
        "auto_review": "<shortened>",
        "permissions": "<shortened>",
        "multi_agent": "<shortened>",
        "token_budget": "<shortened>"
      },
      "include_skills_usage_instructions": false,
      "include_plugin_usage_instructions": true,
      "include_apps_usage_instructions": true,
      "default_reasoning_summary": "none",
      "support_verbosity": true,
      "default_verbosity": "low",
      "apply_patch_tool_type": "freeform",
      "web_search_tool_type": "text_and_image",
      "truncation_policy": {
        "mode": "tokens",
        "limit": 10000
      },
      "supports_image_detail_original": true,
      "context_window": 272000,
      "max_context_window": 872000,
      "comp_hash": "3000",
      "effective_context_window_percent": 95,
      "experimental_supported_tools": [],
      "input_modalities": [
        "text",
        "image"
      ],
      "supports_search_tool": true,
      "supports_experimental_context": false,
      "use_responses_lite": true,
      "node_repl_auto_review_required": false,
      "node_repl_disabled": false,
      "tool_mode": "code_mode_only",
      "multi_agent_version": "v2"
    }
  ]
}
`;

const B04_DAY_MS = 24 * 60 * 60 * 1000;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type B04Doc = Record<string, any>;

function b04FreshDoc(): B04Doc {
  return JSON.parse(CLAUDE_CATALOG_FIXTURE);
}

function b04ClaudeSetup(doc: B04Doc, version = '2.1.332', fileName = 'abc-cc.json'): { dir: string; versionFile: string } {
  const dir = tempDir('b04-claude-');
  writeFileSync(join(dir, fileName), JSON.stringify(doc), 'utf8');
  const versionFile = join(dir, 'last-update-result.json');
  writeFileSync(versionFile, JSON.stringify({ version_to: version }), 'utf8');
  return { dir, versionFile };
}

function b04Opts(dir: string, versionFile: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { now: NOW, claudeCatalogDir: dir, claudeVersionFile: versionFile, zaiDocsFetch: async () => null, ...extra };
}

describe('claude CLI model catalog class (brief 04)', () => {
  it('B1: freshest -cc.json wins; four model ids first, then alias words + opusplan; default from state.model', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const { dir, versionFile } = b04ClaudeSetup(b04FreshDoc());
    // Ignored decoy + an OLDER valid -cc.json (same fixture, smaller fetchedAt).
    writeFileSync(join(dir, 'published-floor.json'), '{"not":"a model catalog"}', 'utf8');
    const older = b04FreshDoc();
    older.fetchedAt -= 1000;
    writeFileSync(join(dir, 'zzz-cc.json'), JSON.stringify(older), 'utf8');
    const c = (await mod.buildModelCatalog(b04Opts(dir, versionFile))).workers['claude'];
    assert.ok(c);
    assert.deepEqual(c.live.slice(0, 4), [
      'claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-4-5-20251001',
    ], 'four model ids in file order');
    // FLIPPED 2026-11-28 (brief A2 fix (a)): 'haiku' used to be listed live even
    // though its default (claude-haiku-5-5) is not among the file's
    // config.models, so the alias resolves no qualified target — only alias
    // words with an entry in aliasTargets are live now.
    for (const id of ['fable', 'opus', 'sonnet', 'opusplan']) {
      assert.ok(c.live.includes(id), `live alias: ${id}`);
    }
    assert.ok(!c.live.includes('haiku'), 'unqualified haiku alias is not live');
    assert.equal(c.default, 'claude-opus-5-5');
    for (const id of ['fable', 'opus', 'sonnet', 'opusplan']) {
      assert.ok(c.aliases.includes(id), `alias: ${id}`);
    }
    assert.ok(!c.aliases.includes('haiku'), 'unqualified haiku alias is not offered');
    assert.deepEqual(c.aliasTargets.opus, ['claude-opus-5-5']);
    assert.ok(c.source.includes('Claude Code model catalog'));
    assert.ok(c.source.includes('abc-cc.json'));
    assert.equal(c.probed, false);
    assert.equal(c.note, undefined);
  });

  it('B2: per-model details carry CLI metadata; models without effort data stay empty', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const { dir, versionFile } = b04ClaudeSetup(b04FreshDoc());
    const c = (await mod.buildModelCatalog(b04Opts(dir, versionFile))).workers['claude'];
    const opus = c.details['claude-opus-5-5'];
    assert.equal(opus.label, 'Opus 5.5');
    assert.equal(opus.family, 'opus');
    assert.equal(opus.section, 'main');
    assert.equal(opus.maxContextTokens, 1000000);
    assert.equal(opus.maxOutputTokens, 128000);
    assert.deepEqual(opus.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(opus.defaultEffort, 'medium');
    assert.equal(opus.thinking, 'effort');
    assert.equal(opus.minCliVersion, '2.1.280');
    assert.equal(opus.fastMode, true);
    assert.deepEqual(opus.usageMultiplierAtLeast, { max: 3.5 });
    assert.equal(opus.recommendedEffort, 'medium');
    assert.ok(c.details['claude-fable-5-2'].usageNotice.startsWith('Fable is the most capable model'));
    const haiku = c.details['claude-haiku-4-5-20251001'];
    assert.equal(haiku.thinking, 'none');
    assert.equal(haiku.section, 'overflow');
    assert.equal(haiku.effortLevels, undefined);
    assert.equal(haiku.defaultEffort, undefined);
    assert.equal(haiku.usageMultiplierAtLeast, undefined);
    assert.equal(c.details['fable'], undefined, 'alias ids get no details');
  });

  it('B3: version gate drops newer models; an unreadable version file gates nothing', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const gated = b04ClaudeSetup(b04FreshDoc(), '2.1.285');
    const c = (await mod.buildModelCatalog(b04Opts(gated.dir, gated.versionFile))).workers['claude'];
    assert.ok(!c.live.includes('claude-fable-5-2'), 'min 2.1.290 > 2.1.285 ⇒ dropped');
    assert.ok(c.live.includes('claude-opus-5-5'), 'min 2.1.280 ≤ 2.1.285 ⇒ kept');
    const plain = b04ClaudeSetup(b04FreshDoc());
    const c2 = (await mod.buildModelCatalog(b04Opts(plain.dir, join(plain.dir, 'no-such-version.json')))).workers['claude'];
    assert.ok(c2.live.includes('claude-fable-5-2'), 'no version gate without a readable version file');
  });

  it('B4: default rule state.model → opus target → live[0]', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const doc = b04FreshDoc();
    doc.catalog.state.model = 'claude-not-in-list';
    const s = b04ClaudeSetup(doc);
    const c = (await mod.buildModelCatalog(b04Opts(s.dir, s.versionFile))).workers['claude'];
    assert.equal(c.default, 'claude-opus-5-5', 'opus target when state.model is not live');
    delete doc.catalog.config.provider_alias_targets.opus;
    doc.catalog.config.models.reverse();
    const s2 = b04ClaudeSetup(doc);
    const c2 = (await mod.buildModelCatalog(b04Opts(s2.dir, s2.versionFile))).workers['claude'];
    assert.equal(c2.default, c2.live[0], 'live[0] when the opus target is gone');
    assert.notEqual(c2.default, 'claude-opus-5-5', 'discrimination: reversed lineup changes live[0]');
  });

  it('B5: a stale catalog is still served, with the exact 7d note', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const doc = b04FreshDoc();
    doc.staleAt = NOW - 8 * B04_DAY_MS;
    const s = b04ClaudeSetup(doc);
    const c = (await mod.buildModelCatalog(b04Opts(s.dir, s.versionFile))).workers['claude'];
    assert.equal(c.note, 'claude model catalog older than 7d');
    assert.ok(c.live.includes('claude-opus-5-5'), 'lineup still served');
  });

  it('B6: empty/corrupt catalog + previous entry carries with the CLI-catalog note; no previous ⇒ settings class', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const previous = {
      version: 1,
      generatedAt: new Date(NOW - B04_DAY_MS).toISOString(),
      workers: { claude: { live: ['opus', 'claude-opus-5'], source: 'old', probed: false, default: 'opus' } },
      deprecated: {},
    };
    await writeFile(join(home, 'model-catalog.json'), JSON.stringify(previous), 'utf8');
    const carried = (await mod.buildModelCatalog(fixtureOpts(fixtures))).workers['claude'];
    assert.deepEqual(carried.live, ['opus', 'claude-opus-5']);
    assert.equal(carried.note, 'Claude Code model catalog unreadable; showing the last known lineup rather than an empty set');
    assert.ok(carried.source.includes('stale cached lineup from the previous catalog (Claude Code model catalog unreadable '));
    const dir = tempDir('b04-corrupt-');
    writeFileSync(join(dir, 'abc-cc.json'), '{ not json', 'utf8');
    const carried2 = (await mod.buildModelCatalog(fixtureOpts(fixtures, { claudeCatalogDir: dir }))).workers['claude'];
    assert.deepEqual(carried2.live, ['opus', 'claude-opus-5']);
    assert.ok(carried2.note.includes('Claude Code model catalog unreadable'));
    // No previous ⇒ the EXISTING settings.json class still serves the lineup.
    const plainHome = await createTempPaHome();
    await createTempConfig(plainHome, [worker('claude', undefined)]);
    const plainFixtures = await writeDynamicFixtures(plainHome);
    const settingsEntry = (await mod.buildModelCatalog({
      ...fixtureOpts(plainFixtures),
      home: plainHome,
      catalogPath: join(plainHome, 'model-catalog.json'),
      logsDir: join(plainHome, 'logs'),
    })).workers['claude'];
    assert.ok(settingsEntry.live.includes('claude-opus-5'));
    assert.equal(settingsEntry.default, 'opus');
    assert.ok(settingsEntry.source.includes('~/.claude/settings.json modelSettings'));
    await cleanup(plainHome);
  });

  it('B7: DISCRIMINATION — the catalog assertion fails on the settings.json-class output', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const settingsEntry = (await mod.buildModelCatalog(fixtureOpts(fixtures))).workers['claude'];
    let failed = false;
    try {
      assert.ok(settingsEntry.live.includes('claude-opus-5-5') && settingsEntry.default === 'claude-opus-5-5');
    } catch {
      failed = true;
    }
    assert.equal(failed, true, 'settings.json-class output MUST fail the discriminating assertion');
    const s = b04ClaudeSetup(b04FreshDoc());
    const catalogEntry = (await mod.buildModelCatalog(b04Opts(s.dir, s.versionFile))).workers['claude'];
    assert.ok(catalogEntry.live.includes('claude-opus-5-5') && catalogEntry.default === 'claude-opus-5-5');
  });

  it('T-alias-qualified: an alias whose default is version-gated out is NOT live; a qualified alias and the builtins stay', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const doc = {
      version: 2,
      fetchedAt: NOW,
      staleAt: NOW + B04_DAY_MS,
      catalog: {
        surface: 'cc',
        config: {
          id: 'cc',
          models: [
            { id: 'claude-opus-5-5', min_claude_code_version: '9.0.0' }, // above the installed CLI
            { id: 'claude-sonnet-5-5' }, // no gate
          ],
          provider_alias_targets: {
            opus: { default: 'claude-opus-5-5' }, // default is gated out
            sonnet: { default: 'claude-sonnet-5-5' }, // default survives the gate
          },
        },
        state: { model: 'claude-sonnet-5-5' },
      },
    };
    const s = b04ClaudeSetup(doc);
    const c = (await mod.buildModelCatalog({
      ...b04Opts(s.dir, s.versionFile),
      modelsDevFetch: async () => null,
      codexModelsCachePath: join(home, 'no-codex-cache.json'),
    })).workers['claude'];
    assert.ok(c);
    assert.ok(!c.live.includes('opus'), 'gated alias word must not be listed live');
    assert.ok(c.live.includes('sonnet'), 'qualified alias word stays live');
    assert.ok(c.live.includes('opusplan'), 'built-in aliases are added separately and stay live');
    assert.ok(c.aliases.includes('sonnet') && c.aliases.includes('opusplan'));
    assert.deepEqual(c.aliasTargets.sonnet, ['claude-sonnet-5-5']);
    assert.equal(c.aliasTargets.opus, undefined, 'gated alias resolves no target');
  });

  it('T-all-gated: a -cc.json whose every model is too new is skipped; the read yields null', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('claude', undefined)]);
    const doc = {
      version: 2,
      fetchedAt: NOW,
      staleAt: NOW + B04_DAY_MS,
      catalog: {
        surface: 'cc',
        config: {
          id: 'cc',
          models: [{ id: 'claude-opus-5-5', min_claude_code_version: '9.0.0' }],
          provider_alias_targets: { opus: { default: 'claude-opus-5-5' } },
        },
        state: { model: 'claude-opus-5-5' },
      },
    };
    const s = b04ClaudeSetup(doc);
    assert.equal(mod.readClaudeModelCatalog(s.dir, s.versionFile), null,
      'a fully version-gated file is skipped, not returned with an empty models list');
  });
});

describe('codex configured default + models-cache (brief 04)', () => {
  const CODEX_PROBE_JSON = JSON.stringify({
    models: [{ slug: 'gpt-5.6-terra', display_name: 'Probe Label', visibility: 'list', priority: 2 }],
  });

  function b04CodexOpts(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      now: NOW,
      probe: async (cli: string) => (cli === 'codex' ? CODEX_PROBE_JSON : null),
      codexModelsCachePath: join(home, 'no-such-cache.json'),
      ...extra,
    };
  }

  it('B9a: config model in live becomes default; otherwise default stays unset', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('codex', undefined)]);
    const configPath = join(home, 'codex.toml');
    writeFileSync(configPath, 'model = "gpt-5.6-terra"\n', 'utf8');
    const c1 = (await mod.buildModelCatalog(b04CodexOpts({ codexConfigPath: configPath }))).workers['codex'];
    assert.equal(c1.default, 'gpt-5.6-terra');
    writeFileSync(configPath, 'model = "not-listed"\n', 'utf8');
    const c2 = (await mod.buildModelCatalog(b04CodexOpts({ codexConfigPath: configPath }))).workers['codex'];
    assert.equal(c2.default, undefined, 'config model outside live ⇒ no invented default');
    const c3 = (await mod.buildModelCatalog(b04CodexOpts({ codexConfigPath: join(home, 'missing.toml') }))).workers['codex'];
    assert.equal(c3.default, undefined, 'no config file ⇒ no default');
  });

  it('B9b: cache fills metadata, probe label wins, invalid cache changes nothing', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('codex', undefined)]);
    const dir = tempDir('b04-codex-');
    const cachePath = join(dir, 'models_cache.json');
    const baseline = (await mod.buildModelCatalog(b04CodexOpts())).workers['codex'];
    assert.equal(baseline.details['gpt-5.6-terra'].label, 'Probe Label');
    writeFileSync(cachePath, CODEX_CACHE_FIXTURE, 'utf8');
    const enriched = (await mod.buildModelCatalog(b04CodexOpts({ codexModelsCachePath: cachePath }))).workers['codex'];
    const d = enriched.details['gpt-5.6-terra'];
    assert.deepEqual(d.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    assert.equal(d.defaultEffort, 'medium');
    assert.equal(d.priority, 2);
    assert.equal(d.maxContextTokens, 272000);
    assert.deepEqual(d.inputModalities, ['text', 'image']);
    assert.equal(d.label, 'Probe Label', 'probe label wins over cache display_name');
    writeFileSync(cachePath, '{ not json', 'utf8');
    const invalid = (await mod.buildModelCatalog(b04CodexOpts({ codexModelsCachePath: cachePath }))).workers['codex'];
    assert.deepEqual(invalid.details, baseline.details, 'an invalid cache changes nothing');
  });
});

// ---------------------------------------------------------------------------
// 2026-11-28 brief 05: per-CLI prices/metadata + one relative-cost rule.
// Both fixtures above are embedded VERBATIM from plans/.../fixtures/.
// ---------------------------------------------------------------------------

const KILO_HEADERS = [
  'kilo/~anthropic/claude-haiku-latest',
  'kilo/baidu/ernie-5.5-flash-preview:free',
  'kilo/openrouter/auto',
  'kilo/z-ai/glm-5v-turbo',
  'google-vertex/claude-haiku-5-5@default',
  'groq/openai/gpt-oss-120b',
];
const OPENCODE_LIVE = [
  'opencode/kimi-k2.6',
  'google-vertex/claude-haiku-5-5@default',
  'google-vertex/claude-fable-5-2@default-fast',
  'opencode/hy4-flash-free',
  'opencode/big-pickle',
  'zai/glm-4.5-flash',
  'zai/glm-5.3-flashx-legal',
  'mystery-sub/mystery-1',
];

describe('kilo --verbose probe (brief 05 A)', () => {
  it('A1: six headers in order, gateway price/metadata records, --verbose source', async () => {
    const mod = await loadCatalogMod();
    assert.deepEqual(mod.PROBED_CLIS.kilo.args, ['models', '--verbose']);
    assert.equal(mod.PROBED_CLIS.kilo.parse, 'kilo-verbose');
    await createTempConfig(home, [worker('kilo', undefined), worker('opencode', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      probe: async (cli: string) => cli === 'kilo'
        ? KILO_VERBOSE_FIXTURE
        : 'google-vertex/claude-haiku-5-5@default\n',
    }));
    const k = catalog.workers['kilo'];
    assert.ok(k.source.includes('kilo models --verbose'), 'source names the verbose flag');
    assert.deepEqual(k.live, KILO_HEADERS);

    const haiku = k.details!['kilo/~anthropic/claude-haiku-latest'];
    assert.equal(haiku.label, 'Anthropic: Claude Haiku Latest');
    assert.equal(haiku.inputPerM, 0.09999999999999999);
    assert.equal(haiku.outputPerM, 0.5);
    assert.equal(haiku.cachedInputPerM, 0.01);
    assert.equal(haiku.cacheWritePerM, 0.125);
    assert.equal(haiku.maxContextTokens, 1000000);
    assert.equal(haiku.maxOutputTokens, 128000);
    assert.equal(haiku.toolCall, true);
    assert.equal(haiku.reasoning, true);
    assert.equal(haiku.attachment, true);
    assert.equal(haiku.releaseDate, '2026-11-28');
    assert.deepEqual(haiku.effortLevels, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(haiku.priceSource, 'kilo models --verbose');

    const free = k.details!['kilo/baidu/ernie-5.5-flash-preview:free'];
    assert.equal(free.free, true);
    assert.equal(free.inputPerM, 0);
    assert.equal(free.outputPerM, 0);
    assert.equal(free.attachment, false);

    const turbo = k.details!['kilo/z-ai/glm-5v-turbo'];
    assert.equal(turbo.inputPerM, 1.2);
    assert.equal(turbo.outputPerM, 4);
    assert.deepEqual(turbo.effortLevels, ['instant', 'thinking'], 'recovers when next lines are header-only');

    const router = k.details!['kilo/openrouter/auto'];
    assert.equal(router.free, false);
    assert.equal('inputPerM' in router, false);
    assert.equal('outputPerM' in router, false);
    assert.equal('priceSource' in router, false);

    // With no models.dev seam, the plain-lines OpenCode id gets only the seed.
    assert.deepEqual(
      catalog.workers['opencode'].details!['google-vertex/claude-haiku-5-5@default'],
      { free: false },
    );
  });

  it('A2: a CLI that ignores --verbose yields exactly today\'s lines result', async () => {
    const mod = await loadCatalogMod();
    const plain = 'kilo/vendor/model-x-free\nkilo/vendor/model-x\n';
    const verbose = mod.parseKiloVerbose(plain);
    const legacy = mod.parseProbeStdout(plain, 'lines');
    assert.deepEqual(verbose.live, legacy.live);
    assert.deepEqual(verbose.details, legacy.details);
  });
});

describe('models.dev enrichment (brief 05 B)', () => {
  it('B3: OpenCode ids get prices, tiers, metadata; claude row untouched', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('opencode', undefined), worker('kilo', undefined), worker('claude', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const urls: string[] = [];
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      probe: async (cli: string) => cli === 'opencode' ? `${OPENCODE_LIVE.join('\n')}\n` : 'kilo/unused-model\n',
      modelsDevFetch: async (url: string) => { urls.push(url); return JSON.stringify(MODELS_DEV_FIXTURE); },
    }));
    assert.deepEqual(urls, ['https://models.dev/api.json'], 'the public registry URL is fetched once');
    const o = catalog.workers['opencode'];
    const kimi = o.details!['opencode/kimi-k2.6'];
    assert.equal(kimi.inputPerM, 0.95);
    assert.equal(kimi.outputPerM, 4);
    assert.equal(kimi.cachedInputPerM, 0.16);
    assert.equal(kimi.label, 'Kimi K2.6');
    assert.equal(kimi.status, 'deprecated');
    assert.equal(kimi.releaseDate, '2026-04-20');
    assert.equal(kimi.priceSource, 'models.dev');
    assert.equal(kimi.priceFetchedAt, ISO_NOW);

    const haiku = o.details!['google-vertex/claude-haiku-5-5@default'];
    assert.equal(haiku.inputPerM, 0.1);
    assert.equal(haiku.outputPerM, 0.5);
    assert.deepEqual(haiku.priceTiers, [{
      aboveContextTokens: 100000, inputPerM: 0.5, outputPerM: 2.5,
      cachedInputPerM: 0.05, cacheWritePerM: 0.625,
    }]);

    const fable = o.details!['google-vertex/claude-fable-5-2@default-fast'];
    assert.equal(fable.inputPerM, 8, 'unique base-id match resolves @default-fast');
    assert.equal(fable.label, 'Claude Fable 5.2');

    const free = o.details!['opencode/hy4-flash-free'];
    assert.equal(free.free, true);
    assert.equal(free.inputPerM, 0);
    assert.equal(free.outputPerM, 0);
    assert.equal('inputPerM' in o.details!['opencode/big-pickle'], false, 'unmarked zero is not $0');
    assert.equal('inputPerM' in o.details!['zai/glm-4.5-flash'], false);
    assert.equal(o.details!['zai/glm-5.3-flashx-legal'].inputPerM, 0.37);
    assert.equal('inputPerM' in o.details!['mystery-sub/mystery-1'], false, 'provider publishes no price');

    const c = catalog.workers['claude'];
    assert.equal(c.details?.['claude-fable-5']?.priceSource, undefined, 'only opencode/kilo are enriched');
  });

  it('B4: Kilo non-gateway ids get models.dev prices; verbose gateway record wins', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('kilo', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      probe: async () => KILO_VERBOSE_FIXTURE,
      modelsDevFetch: async () => JSON.stringify(MODELS_DEV_FIXTURE),
    }));
    const k = catalog.workers['kilo'];
    assert.equal(k.details!['groq/openai/gpt-oss-120b'].inputPerM, 0.15);
    assert.equal(k.details!['groq/openai/gpt-oss-120b'].priceSource, 'models.dev');
    assert.equal(k.details!['google-vertex/claude-haiku-5-5@default'].inputPerM, 0.1);
    const gateway = k.details!['kilo/z-ai/glm-5v-turbo'];
    assert.equal(gateway.priceSource, 'kilo models --verbose', 'CLI record is never overwritten');
    assert.equal(gateway.inputPerM, 1.2);
  });

  it('B5: failed fetch + no cache ⇒ exact note, no prices, skipped empty', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('opencode', undefined), worker('kilo', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const { file, skipped } = await mod.buildModelCatalogDetailed(fixtureOpts(fixtures, {
      probe: async (cli: string) => cli === 'opencode' ? 'opencode/kimi-k2.6\n' : 'kilo/unused\n',
      modelsDevFetch: async () => null,
      modelsDevCachePath: join(home, 'no-models-dev-cache.json'),
    }));
    assert.equal(skipped.length, 0);
    for (const name of ['opencode', 'kilo']) {
      const entry = file.workers[name];
      assert.equal(entry.note, 'models.dev unavailable; prices not refreshed');
      for (const d of Object.values(entry.details ?? {})) {
        assert.equal('inputPerM' in (d as object), false);
        assert.equal('priceSource' in (d as object), false);
      }
    }
  });

  it('B6: a 2-day-old cache supplies prices with the cache\'s fetchedAt', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('opencode', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const cachePath = join(home, 'models-dev-cache.json');
    const cachedAt = new Date(NOW - 2 * 86_400_000).toISOString();
    await writeFile(cachePath, JSON.stringify({ fetchedAt: cachedAt, body: MODELS_DEV_FIXTURE }), 'utf8');
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      probe: async () => 'opencode/kimi-k2.6\n',
      modelsDevFetch: async () => null,
      modelsDevCachePath: cachePath,
    }));
    const kimi = catalog.workers['opencode'].details!['opencode/kimi-k2.6'];
    assert.equal(kimi.inputPerM, 0.95);
    assert.equal(kimi.priceFetchedAt, cachedAt, 'the cache timestamp, not the run clock');
  });

  it('B7: a 31-day-old cache is unavailable', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('opencode', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const cachePath = join(home, 'models-dev-cache.json');
    await writeFile(cachePath, JSON.stringify({
      fetchedAt: new Date(NOW - 31 * 86_400_000).toISOString(), body: MODELS_DEV_FIXTURE,
    }), 'utf8');
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      probe: async () => 'opencode/kimi-k2.6\n',
      modelsDevFetch: async () => null,
      modelsDevCachePath: cachePath,
    }));
    const o = catalog.workers['opencode'];
    assert.equal(o.note, 'models.dev unavailable; prices not refreshed');
    assert.equal('inputPerM' in o.details!['opencode/kimi-k2.6'], false);
  });
});

describe('z.ai plan credits on coding-plan providers (brief 05 C)', () => {
  it('C1: one docs fetch per build; credits on zclaude + coding-plan ids, none on zai', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [
      worker('zclaude', undefined), worker('opencode', undefined), worker('kilo', undefined),
    ]);
    const fixtures = await writeDynamicFixtures(home);
    let fetches = 0;
    const { file, skipped } = await mod.buildModelCatalogDetailed(fixtureOpts(fixtures, {
      probe: async (cli: string) => cli === 'opencode'
        ? 'zai-coding-plan/glm-5.4\nzhipuai-coding-plan/glm-5.4\nzai/glm-5.3-flashx-legal\n'
        : cli === 'kilo' ? 'zai-coding-plan/glm-5.4\n' : null,
      modelsDevFetch: async () => JSON.stringify(MODELS_DEV_FIXTURE),
      zaiDocsFetch: async () => { fetches++; return ZAI_DOCS_FIXTURE; },
    }));
    assert.equal(fetches, 1, 'exactly one docs fetch even with three workers present');
    assert.equal(skipped.length, 0);
    const credits = { input: 4.6, cachedInput: 1.1, output: 16 };
    assert.deepEqual(file.workers['opencode'].details!['zai-coding-plan/glm-5.4'].credits, credits);
    assert.deepEqual(file.workers['opencode'].details!['zhipuai-coding-plan/glm-5.4'].credits, credits);
    assert.deepEqual(file.workers['kilo'].details!['zai-coding-plan/glm-5.4'].credits, credits);
    assert.equal('inputPerM' in file.workers['opencode'].details!['zai-coding-plan/glm-5.4'], false);
    assert.equal('credits' in file.workers['opencode'].details!['zai/glm-5.3-flashx-legal'], false, 'not a coding plan');
    assert.equal(file.workers['zclaude'].details!['glm-5.4[1m]'].relativeCost, 1, 'zclaude numbers unchanged');
  });
});

describe('one relative-cost rule (brief 05 D)', () => {
  it('D1: default / shipped-default / first-member references, two classes, stale removal', async () => {
    const mod = await loadCatalogMod();
    const workers: Record<string, unknown> = {
      devin: {
        live: ['A', 'B', 'C', 'D'], source: 'fixture', probed: true, default: 'A',
        details: {
          A: { inputPerM: 2, outputPerM: 4 },       // blend 10 → reference
          B: { inputPerM: 1, outputPerM: 2 },       // blend 5
          C: { inputPerM: 10, outputPerM: 10 },     // blend 30
          D: { label: 'unpriced', relativeCost: 99 },
        },
      },
      zclaude: {
        live: ['glm-5.3', 'glm-5.3-flash', 'x', 'y'], source: 'fixture', probed: true,
        details: {
          'glm-5.3': { credits: { input: 6.9, cachedInput: 1.7, output: 24 } },      // blend 54.9 → shipped default
          'glm-5.3-flash': { credits: { input: 1.15, cachedInput: 0.28, output: 4 } }, // blend 9.15
          x: { inputPerM: 1, outputPerM: 2 },  // blend 5 → first per-token member
          y: { inputPerM: 2, outputPerM: 4 },  // blend 10
        },
      },
      kilo: {
        live: ['kilo/a', 'kilo/b'], source: 'fixture', probed: true,
        details: {
          'kilo/a': { inputPerM: 1, outputPerM: 4 },  // blend 9 → first member
          'kilo/b': { inputPerM: 2, outputPerM: 8 },  // blend 18
        },
      },
    };
    mod.applyRelativeCost(workers);
    const d = (workers.devin as { details: Record<string, Record<string, number>> }).details;
    assert.equal(d.A.relativeCost, 1);
    assert.equal(d.B.relativeCost, 0.5);
    assert.equal(d.C.relativeCost, 3);
    assert.equal('relativeCost' in d.D, false, 'stale ratio on an unpriced id is removed');
    const z = (workers.zclaude as { details: Record<string, Record<string, number>> }).details;
    assert.equal(z['glm-5.3'].relativeCost, 1, 'shipped workerDefault is the credits reference');
    assert.equal(z['glm-5.3-flash'].relativeCost, 0.167);
    assert.equal(z.x.relativeCost, 1, 'per-token class has its own first-member reference');
    assert.equal(z.y.relativeCost, 2);
    const k = (workers.kilo as { details: Record<string, Record<string, number>> }).details;
    assert.equal(k['kilo/a'].relativeCost, 1, 'first member is the fallback reference');
    assert.equal(k['kilo/b'].relativeCost, 2);
  });

  it('D2: zclaude regression keeps 1 / 0.25 / 1.5 from a real build', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('zclaude', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      zaiDocsFetch: async () => ZAI_DOCS_FIXTURE,
    }));
    const z = catalog.workers['zclaude'];
    assert.equal(z.details!['glm-5.4[1m]'].relativeCost, 1);
    assert.equal(z.details!['glm-5.3-flash[1m]'].relativeCost, 0.25);
    assert.equal(z.details!['glm-5.3'].relativeCost, 1.5);
  });
});

describe('discrimination: checks that can FAIL (brief 05 test 8)', () => {
  it('E1: the "zero router costs $0" assertion passes only without the free condition', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('kilo', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const real = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      probe: async () => KILO_VERBOSE_FIXTURE,
      modelsDevFetch: async () => null,
    }));
    const seed = mod.parseKiloVerbose(KILO_VERBOSE_FIXTURE).details['kilo/openrouter/auto'];
    // The broken parser drops `i > 0 || o > 0 || free` and writes both rates.
    const withoutFreeCondition = { ...seed, inputPerM: 0, outputPerM: 0, priceSource: 'kilo models --verbose' };
    const check = (detail: Record<string, unknown>): boolean => detail.inputPerM === 0;
    assert.equal(check(withoutFreeCondition), true, 'PASS with the free condition removed');
    assert.equal(check(real.workers['kilo'].details!['kilo/openrouter/auto']), false, 'FAIL on the real build (field omitted)');
  });

  it('E2: the "no-price provider costs $0" assertion passes only without publishesPrices', async () => {
    const mod = await loadCatalogMod();
    await createTempConfig(home, [worker('opencode', undefined)]);
    const fixtures = await writeDynamicFixtures(home);
    const catalog = await mod.buildModelCatalog(fixtureOpts(fixtures, {
      probe: async () => 'mystery-sub/mystery-1\n',
      modelsDevFetch: async () => JSON.stringify(MODELS_DEV_FIXTURE),
    }));
    const real = catalog.workers['opencode'].details!['mystery-sub/mystery-1'];
    // The broken enricher drops `publishesPrices(provider)` and writes the zero.
    const withoutGuard = { ...real, inputPerM: 0, outputPerM: 0, priceSource: 'models.dev' };
    const check = (detail: Record<string, unknown>): boolean => detail.inputPerM === 0;
    assert.equal(check(withoutGuard), true, 'PASS with the publishesPrices guard removed');
    assert.equal(check(real), false, 'FAIL on the real build (field omitted)');
  });
});
