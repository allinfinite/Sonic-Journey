/**
 * Sonic Journey - Node.js Server for Audio Processing
 * Handles bass track generation server-side for better performance
 */

import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });

import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { processAudioFile } from './audioProcessor.js';
import { generateJourney } from './journeyGenerator.js';
import { generateMusic } from './musicGenerator.js';
import { startMusicSession, updateMusicPrompt, stopMusicSession } from './musicStreamer.js';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3002;

// Ensure uploads directory exists
const uploadsDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: uploadsDir,
  filename: (req, file, cb) => {
    const uniqueName = `${Date.now()}-${Math.random().toString(36).substring(7)}${path.extname(file.originalname)}`;
    cb(null, uniqueName);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 500 * 1024 * 1024 }, // 500MB limit
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['audio/mpeg', 'audio/wav', 'audio/mp3', 'audio/flac', 'audio/aac', 'audio/ogg', 'audio/x-wav', 'audio/wave'];
    if (allowedTypes.includes(file.mimetype) || file.mimetype.startsWith('audio/')) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only audio files are allowed.'));
    }
  },
});

// Middleware
app.use(cors({
  origin: true, // Allow all origins in development
  credentials: true,
}));
app.use(express.json());

// Body parser errors can contain the submitted text. Keep this route's
// validation failures private, including malformed JSON before the handler.
app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (!/^\/api\/generate-journey\/?$/i.test(req.path)) return next(err);
  const status = typeof err === 'object' && err !== null && 'status' in err && err.status === 413 ? 413 : 400;
  res.status(status).json({ error: status === 413 ? 'Request too large' : 'Invalid request body' });
});

// Error handling for multer
const handleUpload = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  upload.single('audio')(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ error: 'File too large', message: 'Maximum file size is 500MB' });
        }
        return res.status(400).json({ error: 'Upload error', message: err.message });
      }
      return res.status(400).json({ error: 'Upload error', message: err.message });
    }
    next();
  });
};

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Generate journey endpoint
app.post('/api/generate-journey', async (req: express.Request, res: express.Response) => {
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
    const journey = await generateJourney({ prompt, duration });
    
    console.log(`Journey generated with ${journey.phases.length} phases`);
    
    res.json({
      success: true,
      journey,
    });
  } catch {
    console.error('Journey generation failed');
    res.status(500).json({
      error: 'Journey generation failed',
      message: 'Unable to generate a journey right now. Please try again.',
    });
  }
});

// Generate music endpoint (Lyria 2)
app.post('/api/generate-music', async (req: express.Request, res: express.Response) => {
  const { prompt: rawPrompt, negativePrompt } = req.body;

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

  console.log(`Generating music: "${prompt.substring(0, 80)}..."`);

  try {
    const result = await generateMusic(prompt, negativePrompt);
    console.log(`Music generated successfully (${result.mimeType})`);

    res.json({
      success: true,
      audioContent: result.audioContent,
      mimeType: result.mimeType,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    const errorStack = error instanceof Error ? error.stack : '';
    console.error('Music generation error:', errorMessage);
    if (errorStack) console.error('Stack:', errorStack);
    res.status(500).json({
      error: 'Music generation failed',
      message: errorMessage,
    });
  }
});

// Prompt validation limits for URL query parameters
const MIN_PROMPT_LENGTH = 2;
const MAX_PROMPT_LENGTH = 1000;

// Music streaming endpoint (SSE) - continuous real-time music via Lyria RealTime
app.get('/api/music-stream', async (req: express.Request, res: express.Response) => {
  const prompt = (req.query.prompt as string || '').trim();
  const vocalization = req.query.vocalization === 'true';
  if (!prompt) {
    return res.status(400).json({ error: 'prompt query parameter is required' });
  }

  if (prompt.length < MIN_PROMPT_LENGTH) {
    return res.status(400).json({
      error: `Prompt too short — minimum ${MIN_PROMPT_LENGTH} characters`,
      minLength: MIN_PROMPT_LENGTH,
    });
  }

  if (prompt.length > MAX_PROMPT_LENGTH) {
    return res.status(400).json({
      error: `Prompt too long — maximum ${MAX_PROMPT_LENGTH} characters (received ${prompt.length})`,
      maxLength: MAX_PROMPT_LENGTH,
      receivedLength: prompt.length,
    });
  }

  // Set up SSE headers
  // Note: Access-Control-Allow-Origin is already set by the cors() middleware;
  // do NOT duplicate it here or browsers will reject the response.
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });

  console.log(`Music stream started: "${prompt.substring(0, 80)}"${vocalization ? ' [vocalization]' : ''}`);

  try {
    await startMusicSession(
      prompt,
      // onChunk: forward audio data as SSE event
      (base64Pcm) => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ audio: base64Pcm })}\n\n`);
        }
      },
      // onError
      (error) => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
          res.end();
        }
      },
      // onClose
      () => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
          res.end();
        }
      },
      vocalization,
    );
  } catch (error) {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ error: error instanceof Error ? error.message : 'Failed to start music stream' })}\n\n`);
      res.end();
    }
  }

  // Clean up when client disconnects
  req.on('close', () => {
    console.log('Music stream: client disconnected');
    stopMusicSession();
  });
});

// Update music stream prompt (for phase transitions)
app.post('/api/music-stream/prompt', async (req: express.Request, res: express.Response) => {
  const { prompt: rawPrompt, vocalization } = req.body;
  if (!rawPrompt || typeof rawPrompt !== 'string') {
    return res.status(400).json({ error: 'prompt is required' });
  }

  const prompt = rawPrompt.trim();
  if (prompt.length < MIN_PROMPT_LENGTH) {
    return res.status(400).json({ error: `Prompt too short — minimum ${MIN_PROMPT_LENGTH} characters` });
  }
  if (prompt.length > MAX_PROMPT_LENGTH) {
    return res.status(400).json({ error: `Prompt too long — maximum ${MAX_PROMPT_LENGTH} characters (received ${prompt.length})` });
  }

  try {
    await updateMusicPrompt(prompt, vocalization);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({
      error: 'Failed to update prompt',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// Stop music stream
app.post('/api/music-stream/stop', async (_req: express.Request, res: express.Response) => {
  await stopMusicSession();
  res.json({ success: true });
});

// Serve output files
const outputDir = path.join(__dirname, '../output');
if (!fs.existsSync(outputDir)) {
  fs.mkdirSync(outputDir, { recursive: true });
}
app.use('/output', express.static(outputDir));

// Process audio endpoint
app.post('/api/process', handleUpload, async (req: express.Request, res: express.Response) => {
  const startTime = Date.now();
  
  if (!req.file) {
    return res.status(400).json({ error: 'No audio file provided' });
  }

  const fileSizeMB = req.file.size / 1024 / 1024;
  console.log(`Processing file: ${req.file.originalname} (${fileSizeMB.toFixed(2)} MB)`);

  try {
    // Parse config from request body
    const config = req.body.config ? JSON.parse(req.body.config) : {};
    
    // Process the audio file
    const result = await processAudioFile(req.file.path, config, (progress) => {
      console.log(`Progress: ${progress.stage} - ${progress.progress.toFixed(1)}%`);
    });

    // Clean up uploaded file
    fs.unlink(req.file.path, (err) => {
      if (err) console.error('Error deleting temp file:', err);
    });

    const processingTime = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`Processing complete in ${processingTime}s`);

    // For large files (>50MB output), save to disk and return URLs
    const outputSizeMB = result.bassBuffer.length / 1024 / 1024;
    
    if (outputSizeMB > 50) {
      // Save files to output directory
      const timestamp = Date.now();
      const bassFileName = `bass-${timestamp}.wav`;
      const mixedFileName = `mixed-${timestamp}.wav`;
      
      fs.writeFileSync(path.join(outputDir, bassFileName), result.bassBuffer);
      fs.writeFileSync(path.join(outputDir, mixedFileName), result.mixedBuffer);
      
      // Clean up old files (keep only last 10)
      const files = fs.readdirSync(outputDir)
        .filter(f => f.endsWith('.wav'))
        .map(f => ({ name: f, time: fs.statSync(path.join(outputDir, f)).mtime.getTime() }))
        .sort((a, b) => b.time - a.time);
      
      if (files.length > 10) {
        files.slice(10).forEach(f => {
          fs.unlinkSync(path.join(outputDir, f.name));
        });
      }
      
      console.log(`Large file - saved to disk: ${bassFileName}, ${mixedFileName}`);
      
      res.json({
        success: true,
        processingTime: parseFloat(processingTime),
        analysis: result.analysis,
        // Return URLs instead of base64 for large files
        bassAudioUrl: `/output/${bassFileName}`,
        mixedAudioUrl: `/output/${mixedFileName}`,
        format: 'wav',
        streamMode: true,
      });
    } else {
      // Small files - return as base64
      res.json({
        success: true,
        processingTime: parseFloat(processingTime),
        analysis: result.analysis,
        bassAudio: result.bassBuffer.toString('base64'),
        mixedAudio: result.mixedBuffer.toString('base64'),
        format: 'wav',
        streamMode: false,
      });
    }

  } catch (error) {
    console.error('Processing error:', error);
    
    // Clean up on error
    if (req.file?.path) {
      fs.unlink(req.file.path, () => {});
    }
    
    res.status(500).json({ 
      error: 'Audio processing failed', 
      message: error instanceof Error ? error.message : 'Unknown error' 
    });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(`🎵 Sonic Journey Server running on http://localhost:${PORT}`);
  console.log(`   POST /api/process - Upload and process audio`);
  console.log(`   POST /api/generate-journey - Generate journey from prompt`);
  console.log(`   GET /api/health - Health check`);
});
