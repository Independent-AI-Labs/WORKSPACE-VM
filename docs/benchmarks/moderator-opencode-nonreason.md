# OpenCode non-reasoning moderator scores

Date: 2026-11-05

Historical note: the classifier prompt gained explicit answer-mode and user-question
rules after this run. These scores predate that change and are not comparable to
later runs.

Labeled cases: 27. One provider per model id. Duplicate providers were not scored twice.

A sub-50 ms average is a failed call, not a judgment.

| Model | Class | Match | Avg time | Provider |
| --- | --- | --- | --- | --- |
| gpt-5.6-luna | variant-none | 27/27 | 1183 ms | workspace-gw-opencode-go-api-key |
| gpt-6-luna | variant-none | 26/27 | 1603 ms | workspace-gw-opencode-go-api-key |
| hy3 | variant-none | 24/27 | 5699 ms | workspace-gw-opencode-go-api-key |
| hy4-preview | variant-none | 24/27 | 9680 ms | workspace-gw-opencode-go-api-key |
| gpt-6-sol | variant-none | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| nemotron-3.5-super-vl-free | variant-none | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| mistral-large-4 | variant-none | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| gpt-5.6-terra | variant-none | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| jev-1.13 | reasoning-false | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| gpt-5.2 | variant-none | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| claude-opus-5-5-backup | reasoning-false | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| gpt-5.6-sol | variant-none | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| jev-1.13-free | reasoning-false | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| gpt-5.3-codex | variant-none | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| gpt-5.4 | variant-none | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| gpt-5.4-mini | variant-none | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| test | reasoning-false | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| gpt-5.1 | variant-none | 0/27 | 8 ms | workspace-gw-opencode-zen-api-key |
| grok-imagine-image-quality | reasoning-false | 0/27 | 8 ms | workspace-gw-grok-passthrough |
| grok-imagine-video-1.5 | reasoning-false | 0/27 | 8 ms | workspace-gw-grok-passthrough |
| grok-imagine-image | reasoning-false | 0/27 | 8 ms | workspace-gw-grok-passthrough |
| grok-4.20-0309-non-reasoning | reasoning-false | 0/27 | 8 ms | workspace-gw-grok-passthrough |
| grok-imagine-video | reasoning-false | 0/27 | 8 ms | workspace-gw-grok-passthrough |
| grok-imagine-video-1.5-lite | reasoning-false | 0/27 | 8 ms | workspace-gw-grok-passthrough |
| gpt-5.4-nano | variant-none | 0/27 | 9 ms | workspace-gw-opencode-zen-api-key |
| gpt-5.5 | variant-none | 0/27 | 9 ms | workspace-gw-opencode-zen-api-key |
| minimax-m2.5 | reasoning-false | 0/27 | 142 ms | workspace-gw-opencode-go-api-key |
| omen-alpha | reasoning-false | 0/27 | 143 ms | workspace-gw-opencode-go-api-key |
| qwen3.6-plus | reasoning-false | 0/27 | 148 ms | workspace-gw-opencode-go-api-key |
| glm-5.1 | reasoning-false | 0/27 | 160 ms | workspace-gw-opencode-go-api-key |
| kimi-k2.6 | reasoning-false | 0/27 | 174 ms | workspace-gw-opencode-go-api-key |
| grok-4.6 | reasoning-false | 0/27 | 183 ms | workspace-gw-opencode-go-api-key |
| happyhorse-1.1-i2v | reasoning-false | 0/27 | 254 ms | workspace-gw-alibaba-token-plan-passthrough |
| qwen-image-2.0 | reasoning-false | 0/27 | 255 ms | workspace-gw-alibaba-token-plan-passthrough |
| qwen-image-2.0-pro | reasoning-false | 0/27 | 258 ms | workspace-gw-alibaba-token-plan-passthrough |
| happyhorse-1.1-t2v | reasoning-false | 0/27 | 258 ms | workspace-gw-alibaba-token-plan-passthrough |
| happyhorse-1.1-r2v | reasoning-false | 0/27 | 259 ms | workspace-gw-alibaba-token-plan-passthrough |
| wan2.7-image-pro | reasoning-false | 0/27 | 298 ms | workspace-gw-alibaba-token-plan-passthrough |
| gpt-4 | reasoning-false | 0/27 | 382 ms | workspace-gw-openai-device-oauth |
| gpt-image-1-mini | reasoning-false | 0/27 | 386 ms | workspace-gw-openai-device-oauth |
| gpt-4.1-nano | reasoning-false | 0/27 | 389 ms | workspace-gw-openai-device-oauth |
| gpt-4o-2024-05-13 | reasoning-false | 0/27 | 392 ms | workspace-gw-openai-device-oauth |
| gpt-4o-2024-11-20 | reasoning-false | 0/27 | 395 ms | workspace-gw-openai-device-oauth |
| gpt-4o-mini | reasoning-false | 0/27 | 395 ms | workspace-gw-openai-device-oauth |
| gpt-5.6 | variant-none | 0/27 | 397 ms | workspace-gw-openai-device-oauth |
| gpt-image-1.5 | reasoning-false | 0/27 | 402 ms | workspace-gw-openai-device-oauth |
| text-embedding-3-large | reasoning-false | 0/27 | 404 ms | workspace-gw-openai-device-oauth |
| chatgpt-image-latest | reasoning-false | 0/27 | 412 ms | workspace-gw-openai-device-oauth |
| gpt-4.1 | reasoning-false | 0/27 | 418 ms | workspace-gw-openai-device-oauth |
| gpt-4.1-mini | reasoning-false | 0/27 | 430 ms | workspace-gw-openai-device-oauth |
| gpt-daybreak-blue-latest | variant-none | 0/27 | 444 ms | workspace-gw-openai-device-oauth |
| text-embedding-3-small | reasoning-false | 0/27 | 458 ms | workspace-gw-openai-device-oauth |
| gpt-5.3-codex-spark | variant-none | 0/27 | 463 ms | workspace-gw-openai-device-oauth |
| gpt-4o-2024-08-06 | reasoning-false | 0/27 | 499 ms | workspace-gw-openai-device-oauth |
| text-embedding-ada-002 | reasoning-false | 0/27 | 520 ms | workspace-gw-openai-device-oauth |
| qwen3.7-max | reasoning-false | 0/27 | 556 ms | workspace-gw-opencode-go-api-key |
| gpt-3.5-turbo | reasoning-false | 0/27 | 629 ms | workspace-gw-openai-device-oauth |
| gpt-4-turbo | reasoning-false | 0/27 | 759 ms | workspace-gw-openai-device-oauth |
| wan2.7-image | reasoning-false | 0/27 | 826 ms | workspace-gw-alibaba-token-plan-passthrough |
| gpt-image-1 | reasoning-false | 0/27 | 834 ms | workspace-gw-openai-device-oauth |
| gpt-daybreak-red-latest | variant-none | 0/27 | 862 ms | workspace-gw-openai-device-oauth |
| gpt-image-2 | reasoning-false | 0/27 | 957 ms | workspace-gw-openai-device-oauth |
| gpt-4o | reasoning-false | 0/27 | 982 ms | workspace-gw-openai-device-oauth |
