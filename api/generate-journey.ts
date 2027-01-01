/**
 * Vercel serverless function for journey generation
 * Self-contained with all necessary code to avoid import issues
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import OpenAI from 'openai';

// Types (inlined to avoid import issues)
type RhythmMode = 'still' | 'breathing' | 'heartbeat' | 'theta' | 'alpha';
type EntrainmentMode = 'none' | 'breathing' | 'heartbeat' | 'delta' | 'theta' | 'alpha';

interface FrequencyRange {
  start: number;
  end: number;
}

interface AmplitudeRange {
  start: number;
  end: number;
}

interface PhaseConfig {
  name: string;
  duration: number;
  frequency: FrequencyRange;
  amplitude: AmplitudeRange;
  breath_cycle_sec?: number;
  fm_depth?: number;
  fm_rate?: number;
  rhythm_mode?: RhythmMode;
  entrainment_mode?: EntrainmentMode;
  entrainment_rate?: number;
  support_frequency?: FrequencyRange;
}

interface LayerConfig {
  base_carrier: boolean;
  support_carrier: boolean;
  texture_layer: boolean;
}

interface SafetyConfig {
  max_rms_db: number;
  peak_ceiling_db: number;
}

interface JourneyConfig {
  name: string;
  description?: string;
  duration_minutes: number;
  sample_rate: number;
  layers: LayerConfig;
  safety: SafetyConfig;
  phases: PhaseConfig[];
}

const DEFAULT_LAYERS: LayerConfig = {
  base_carrier: true,
  support_carrier: true,
  texture_layer: false,
};

const DEFAULT_SAFETY: SafetyConfig = {
  max_rms_db: -14,
  peak_ceiling_db: -1,
};

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  // Do not let SDK diagnostics log request/response content.
  logLevel: 'off',
});

function createSystemPrompt(): string {
  return `You are an expert in vibroacoustic therapy and sound healing. Your task is to generate therapeutic audio journey configurations based on user descriptions.

VIBROACOUSTIC PRINCIPLES:
- Frequencies 20-40 Hz: Deep grounding, body resonance, delta/theta states
- Frequencies 40-60 Hz: Centered, balanced, alpha states
- Frequencies 60-90 Hz: Energizing, activating, beta states
- Lower frequencies (20-40 Hz) promote deep relaxation and rest
- Higher frequencies (60-90 Hz) promote alertness and energy

RHYTHM MODES:
- "still": No pulsing (for steady states)
- "breathing": Slow breathing rhythm (~12-16 sec cycles)
- "heartbeat": Heartbeat rhythm (~60 BPM)
- "theta": Theta wave entrainment (4-7 Hz)
- "alpha": Alpha wave entrainment (8-12 Hz)

PHASE STRUCTURE:
A journey typically has 3-6 phases:
1. Opening/Settling (10-20% of duration) - Gentle entry, fade in
2. Main Journey (40-60% of duration) - Core therapeutic experience
3. Transition/Integration (10-20% of duration) - Processing and shifting
4. Closing/Return (10-20% of duration) - Gentle return, fade out

AMPLITUDE GUIDELINES:
- Start phases at 0.0-0.3 for gentle entry
- Peak at 0.5-0.7 for main journey phases
- End at 0.0-0.3 for gentle exit
- Never exceed 0.8 for safety

FREQUENCY GUIDELINES:
- Deep relaxation/meditation: 28-40 Hz
- Balanced/centered: 40-50 Hz
- Energizing/uplifting: 50-70 Hz
- Activating: 70-90 Hz
- Always stay within 20-120 Hz range

OUTPUT FORMAT:
Return a JSON object with this exact structure:
{
  "name": "Journey Name",
  "description": "Brief description",
  "duration_minutes": <number>,
  "sample_rate": 48000,
  "layers": {
    "base_carrier": true,
    "support_carrier": true,
    "texture_layer": false
  },
  "phases": [
    {
      "name": "Phase Name",
      "duration": <minutes>,
      "frequency": { "start": <Hz>, "end": <Hz> },
      "amplitude": { "start": <0-1>, "end": <0-1> },
      "breath_cycle_sec": <seconds>,
      "fm_depth": <0-0.2>,
      "rhythm_mode": "breathing" | "still" | "heartbeat" | "theta" | "alpha",
      "entrainment_mode": "breathing" | "none" | "heartbeat" | "theta" | "alpha"
    }
  ]
}

IMPORTANT:
- Phase durations must sum to exactly match duration_minutes
- All frequencies must be between 20-120 Hz
- All amplitudes must be between 0-1
- Use appropriate rhythm modes for the therapeutic intent
- Create smooth transitions between phases: each phase must begin at the previous phase’s ending frequency and amplitude. Use gradual glides, not abrupt jumps.`;
}

function createUserPrompt(userPrompt: string, duration: number): string {
  return `Create a vibroacoustic therapy journey based on this description:

"${userPrompt}"

Requirements:
- Total duration: ${duration} minutes
- Generate 3-${Math.min(6, Math.floor(duration))} phases that create a complete therapeutic arc; keep each phase between 1 and 60 minutes
- Match the frequency ranges and rhythms to the user's intent
- Ensure smooth transitions between phases: match the previous ending frequency and amplitude to the next starting values.
- Make phase names descriptive and meaningful

Return the journey configuration as JSON.`;
}

function validateAndNormalizeJourney(
  parsed: any,
  requestedDuration: number
): JourneyConfig {
  if (!parsed.name || !parsed.phases || !Array.isArray(parsed.phases)) {
    throw new Error('Invalid journey structure from AI');
  }

  const phases: PhaseConfig[] = parsed.phases.map((phase: any, index: number) => {
    let duration = phase.duration;
    if (phase.start_min !== undefined && phase.end_min !== undefined) {
      duration = phase.end_min - phase.start_min;
    }
    if (!duration || duration <= 0) {
      duration = 15;
    }

    const freqStart = Math.max(20, Math.min(120, phase.frequency?.start || 40));
    const freqEnd = Math.max(20, Math.min(120, phase.frequency?.end || 40));

    const ampStart = Math.max(0, Math.min(1, phase.amplitude?.start ?? 0.5));
    const ampEnd = Math.max(0, Math.min(1, phase.amplitude?.end ?? 0.5));

    const validRhythms: RhythmMode[] = ['still', 'breathing', 'heartbeat', 'theta', 'alpha'];
    const rhythmMode = validRhythms.includes(phase.rhythm_mode)
      ? phase.rhythm_mode
      : 'breathing';

    return {
      name: phase.name || `Phase ${index + 1}`,
      duration: Math.max(1, Math.min(60, duration)),
      frequency: { start: freqStart, end: freqEnd },
      amplitude: { start: ampStart, end: ampEnd },
      breath_cycle_sec: Math.max(8, Math.min(24, phase.breath_cycle_sec || 12)),
      fm_depth: Math.max(0, Math.min(0.2, phase.fm_depth || 0.1)),
      rhythm_mode: rhythmMode,
      entrainment_mode: phase.entrainment_mode || phase.rhythm_mode || 'breathing',
    };
  });

  // Enforce continuous boundaries even when the model proposes mismatched
  // endpoints. Preserve the opening/closing values and phase durations.
  for (let i = 1; i < phases.length; i++) {
    const previous = phases[i - 1];
    const current = phases[i];
    const frequency = (previous.frequency.end + current.frequency.start) / 2;
    // Use the gentler of the two proposed amplitudes, never a louder join.
    const amplitude = Math.min(previous.amplitude.end, current.amplitude.start);
    previous.frequency.end = current.frequency.start = frequency;
    previous.amplitude.end = current.amplitude.start = amplitude;
  }

  const totalDuration = phases.reduce((sum, p) => sum + p.duration, 0);
  // Maintain the existing 1–60 minute phase bounds while matching the
  // requested duration, including fractional-minute model responses.
  if (!Number.isFinite(totalDuration) || !Number.isFinite(requestedDuration) ||
      requestedDuration < phases.length || requestedDuration > 60 * phases.length) {
    throw new Error('Cannot fit phases to requested duration');
  }
  if (Math.abs(totalDuration - requestedDuration) > 1e-9) {
    let low = 0;
    let high = 60;
    const scaledDuration = (duration: number, scale: number) =>
      Math.max(1, Math.min(60, duration * scale));
    for (let i = 0; i < 64; i++) {
      const scale = (low + high) / 2;
      const total = phases.reduce((sum, p) => sum + scaledDuration(p.duration, scale), 0);
      if (total < requestedDuration) low = scale;
      else high = scale;
    }
    for (const phase of phases) {
      phase.duration = scaledDuration(phase.duration, (low + high) / 2);
    }
    const diff = requestedDuration - phases.reduce((sum, p) => sum + p.duration, 0);
    const adjustable = phases.find(p => p.duration + diff >= 1 && p.duration + diff <= 60);
    if (adjustable) adjustable.duration += diff;
  }
  const finalTotal = phases.reduce((sum, p) => sum + p.duration, 0);
  if (Math.abs(finalTotal - requestedDuration) > 1e-8) {
    throw new Error('Phase durations do not match requested duration');
  }

  return {
    name: parsed.name || 'Generated Journey',
    description: parsed.description || `A ${requestedDuration}-minute therapeutic journey`,
    duration_minutes: requestedDuration,
    sample_rate: parsed.sample_rate || 48000,
    layers: parsed.layers || DEFAULT_LAYERS,
    safety: parsed.safety || DEFAULT_SAFETY,
    phases,
  };
}

async function generateJourney(prompt: string, duration: number): Promise<JourneyConfig> {
  const systemPrompt = createSystemPrompt();
  const userPrompt = createUserPrompt(prompt, duration);

  const completion = await openai.chat.completions.create({
    model: 'gpt-6-luna',
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    reasoning_effort: 'none',
    response_format: { type: 'json_object' },
    max_completion_tokens: 2000,
  });

  const responseContent = completion.choices[0]?.message?.content;
  if (!responseContent || completion.choices[0]?.finish_reason !== 'stop') {
    throw new Error('No response from OpenAI');
  }

  const parsed = JSON.parse(responseContent);
  return validateAndNormalizeJourney(parsed, duration);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Handle CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Check for API key
  if (!process.env.OPENAI_API_KEY) {
    console.error('OPENAI_API_KEY is not set');
    return res.status(500).json({
      error: 'Server configuration error',
      message: 'OPENAI_API_KEY environment variable is not set. Please configure it in Vercel project settings.',
    });
  }

  const { prompt: rawPrompt, duration } = req.body ?? {};

  if (!rawPrompt || typeof rawPrompt !== 'string') {
    return res.status(400).json({ error: 'Prompt is required' });
  }

  const prompt = rawPrompt.trim();
  if (prompt.length < 2) {
    return res.status(400).json({ error: 'Prompt too short — minimum 2 characters' });
  }
  if (prompt.length > 2000) {
    return res.status(400).json({ error: `Prompt too long — maximum 2000 characters (received ${prompt.length})` });
  }

  if (!duration || typeof duration !== 'number' || duration < 5 || duration > 180) {
    return res.status(400).json({ error: 'Duration must be between 5 and 180 minutes' });
  }

  // Keep operational metadata only; the prompt can contain personal information.
  console.log(`Generating journey (${duration} minutes)`);

  try {
    const journey = await generateJourney(prompt, duration);
    
    console.log(`Journey generated with ${journey.phases.length} phases`);
    
    return res.json({
      success: true,
      journey,
    });
  } catch {
    // Provider and JSON parsing errors may contain submitted or generated text.
    console.error('Journey generation failed');
    return res.status(500).json({
      error: 'Journey generation failed',
      message: 'Unable to generate a journey right now. Please try again.',
    });
  }
}
