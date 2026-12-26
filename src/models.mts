// The models a step may use. Shared by the run script, the launcher and the
// dashboard API, so the picker can never offer a model the run would reject.
// All four were checked against the Claude Max plan on 2026-12-21.

import type { Model } from "./types.mts";

export const MODELS: Model[] = [
  { id: "claude-fable-5-2", label: "Fable 5.2", short: "fable" },
  { id: "claude-opus-5-6", label: "Opus 5.6", short: "opus" },
  { id: "claude-sonnet-5-6", label: "Sonnet 5.6", short: "sonnet" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5", short: "haiku" },
];

export const MODEL_IDS = MODELS.map((m) => m.id);

export const findModel = (id: string | null | undefined): Model | null => MODELS.find((m) => m.id === id) ?? null;
