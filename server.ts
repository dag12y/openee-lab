import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

interface ChatHistoryMessage {
  role: 'user' | 'model';
  text: string;
}

interface LabContextPayload {
  waveform?: string;
  harmonicCount?: number;
  fundamentalFreq?: number;
  amplitude?: number;
  phaseDeg?: number;
  dcOffset?: number;
  dutyCycle?: number;
  activeSection?: string;
  activeExperiment?: string | null;
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function sanitizeLabContext(raw: unknown): LabContextPayload {
  if (!raw || typeof raw !== 'object') {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  return {
    waveform: typeof obj.waveform === 'string' ? obj.waveform.slice(0, 40) : undefined,
    harmonicCount: typeof obj.harmonicCount === 'number' && Number.isFinite(obj.harmonicCount)
      ? Math.max(1, Math.min(200, Math.round(obj.harmonicCount)))
      : undefined,
    fundamentalFreq: typeof obj.fundamentalFreq === 'number' && Number.isFinite(obj.fundamentalFreq)
      ? obj.fundamentalFreq
      : undefined,
    amplitude: typeof obj.amplitude === 'number' && Number.isFinite(obj.amplitude)
      ? obj.amplitude
      : undefined,
    phaseDeg: typeof obj.phaseDeg === 'number' && Number.isFinite(obj.phaseDeg)
      ? obj.phaseDeg
      : undefined,
    dcOffset: typeof obj.dcOffset === 'number' && Number.isFinite(obj.dcOffset)
      ? obj.dcOffset
      : undefined,
    dutyCycle: typeof obj.dutyCycle === 'number' && Number.isFinite(obj.dutyCycle)
      ? obj.dutyCycle
      : undefined,
    activeSection: typeof obj.activeSection === 'string' ? obj.activeSection.slice(0, 60) : undefined,
    activeExperiment: typeof obj.activeExperiment === 'string' ? obj.activeExperiment.slice(0, 100) : null,
  };
}

function buildSystemInstruction(ctx: LabContextPayload): string {
  const contextLines = [
    ctx.waveform ? `- Waveform: ${ctx.waveform}` : null,
    ctx.harmonicCount !== undefined ? `- Selected Fourier Terms (N): ${ctx.harmonicCount}` : null,
    ctx.fundamentalFreq !== undefined ? `- Fundamental Frequency (f0): ${ctx.fundamentalFreq} Hz` : null,
    ctx.amplitude !== undefined ? `- Amplitude (A): ${ctx.amplitude}` : null,
    ctx.phaseDeg !== undefined ? `- Phase Shift: ${ctx.phaseDeg}°` : null,
    ctx.dcOffset !== undefined ? `- DC Offset: ${ctx.dcOffset}` : null,
    ctx.waveform === 'pulse' && ctx.dutyCycle !== undefined
      ? `- Duty Cycle: ${Math.round(ctx.dutyCycle * 100)}%`
      : null,
    ctx.activeSection ? `- Current Workspace: ${ctx.activeSection}` : null,
    ctx.activeExperiment ? `- Active Guided Experiment: ${ctx.activeExperiment}` : null,
  ]
    .filter(Boolean)
    .join('\n');

  return `You are an expert electrical engineering professor and signal processing tutor inside FOURIER LAB.
Help students and educators understand Fourier Series, harmonics, frequency spectra, symmetry, and signal reconstruction.

Current Laboratory Configuration:
${contextLines || '- Default laboratory configuration'}

Guidelines:
1. Reference the user's current waveform and parameters directly when helpful (for example, explaining why their current square wave only has odd harmonics or how their duty cycle affects even harmonics and DC offset).
2. Write clear mathematical expressions using standard LaTeX delimiters ($...$ for inline math, $$...$$ for display equations) so the interface can render them cleanly.
3. For square and triangle waves, remind students that the selected term count N counts nonzero terms (e.g., 5 terms = harmonics 1, 3, 5, 7, 9).
4. Keep explanations structured, accurate, and pedagogical. When asked for practice problems, give 1–2 concise engineering problems with a hidden/clearly separated step-by-step solution at the end.
5. Never fabricate measurements outside standard Fourier mathematics.`;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '128kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    const aiReady = Boolean(getGeminiClient());
    res.json({ ok: true, assistantAvailable: aiReady });
  });

  app.post('/api/assistant', async (req: Request, res: Response) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'The AI Learning Assistant is currently unavailable because GEMINI_API_KEY is not configured in this environment. All Fourier simulations remain fully operational.',
        code: 'API_KEY_MISSING',
      });
      return;
    }

    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body.prompt !== 'string' || !body.prompt.trim()) {
      res.status(400).json({ error: 'A non-empty prompt is required.', code: 'INVALID_REQUEST' });
      return;
    }

    const prompt = body.prompt.trim().slice(0, 4000);
    const labContext = sanitizeLabContext(body.labContext);

    const rawHistory = Array.isArray(body.history) ? body.history : [];
    const sanitizedHistory: ChatHistoryMessage[] = rawHistory
      .slice(-10)
      .filter((item): item is ChatHistoryMessage => {
        if (!item || typeof item !== 'object') return false;
        const candidate = item as Record<string, unknown>;
        return (
          (candidate.role === 'user' || candidate.role === 'model') &&
          typeof candidate.text === 'string' &&
          candidate.text.trim().length > 0
        );
      })
      .map((item) => ({
        role: item.role,
        text: item.text.slice(0, 3000),
      }));

    try {
      const contents = [
        ...sanitizedHistory.map((m) => ({
          role: m.role,
          parts: [{ text: m.text }],
        })),
        {
          role: 'user' as const,
          parts: [{ text: prompt }],
        },
      ];

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents,
        config: {
          systemInstruction: buildSystemInstruction(labContext),
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });

      const replyText = response.text?.trim();
      if (!replyText) {
        res.status(502).json({
          error: 'The AI Learning Assistant returned an empty response. Please try again.',
          code: 'EMPTY_RESPONSE',
        });
        return;
      }

      res.json({ reply: replyText });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown upstream error';
      console.error('Gemini API error:', message);
      res.status(502).json({
        error: 'Unable to reach the AI Learning Assistant right now. You can continue using all simulation tools locally.',
        code: 'UPSTREAM_ERROR',
      });
    }
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`FOURIER LAB server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
