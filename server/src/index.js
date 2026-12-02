import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { User, Game } from './models.js';

const app = express();
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const JWT_SECRET = process.env.JWT_SECRET;
const isProduction = process.env.NODE_ENV === 'production';

app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: process.env.CLIENT_ORIGIN || 'http://localhost:5173', credentials: true }));
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7' });
const gameLimiter = rateLimit({ windowMs: 60 * 1000, limit: 20, standardHeaders: 'draft-7' });

function publicUser(user) {
  return {
    _id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role,
    score: user.score,
    gamesPlayed: user.gamesPlayed,
    gamesWon: user.gamesWon,
  };
}

function tokenFor(user) {
  return jwt.sign({ sub: String(user._id) }, JWT_SECRET, { expiresIn: '7d' });
}

function setAuthCookie(res, user) {
  res.cookie('session', tokenFor(user), {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

async function requireUser(req, res, next) {
  try {
    const token = req.cookies.session;
    if (!token) return res.status(401).json({ error: 'Please log in to continue.' });
    const payload = jwt.verify(token, JWT_SECRET);
    const user = await User.findById(payload.sub);
    if (!user) return res.status(401).json({ error: 'Please log in again.' });
    req.user = user;
    next();
  } catch {
    res.status(401).json({ error: 'Please log in again.' });
  }
}

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Administrator access required.' });
  next();
}

app.get('/api/auth/me', async (req, res) => {
  try {
    const token = req.cookies.session;
    if (!token) return res.json({ user: null });
    const payload = jwt.verify(token, JWT_SECRET);
    const user = await User.findById(payload.sub);
    res.json({ user: user ? publicUser(user) : null });
  } catch {
    res.json({ user: null });
  }
});

app.post('/api/auth/register', authLimiter, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (name.length < 2 || name.length > 30) return res.status(400).json({ error: 'Name must be between 2 and 30 characters.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (password.length < 8 || password.length > 72) return res.status(400).json({ error: 'Password must be between 8 and 72 characters.' });
    if (await User.findOne({ email })) return res.status(409).json({ error: 'An account with that email already exists.' });
    const user = await User.create({ name, email, passwordHash: await bcrypt.hash(password, 12) });
    setAuthCookie(res, user);
    res.status(201).json({ user: publicUser(user) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not create your account. Please try again.' });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const user = await User.findOne({ email });
    if (!user || !(await user.checkPassword(password))) return res.status(401).json({ error: 'Email or password is incorrect.' });
    setAuthCookie(res, user);
    res.json({ user: publicUser(user) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not log you in. Please try again.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('session', { httpOnly: true, secure: isProduction, sameSite: isProduction ? 'none' : 'lax' });
  res.json({ ok: true });
});

app.post('/api/game/puzzle', requireUser, gameLimiter, async (req, res) => {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    let response;
    try {
      response = await fetch('https://marcconrad.com/uob/banana/api.php?out=json&base64=no', { signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) throw new Error(`Banana API returned ${response.status}`);
    const puzzle = await response.json();
    const image = puzzle.question || puzzle.image;
    const solution = puzzle.solution ?? puzzle.answer;
    if (!image || solution === undefined || solution === null) throw new Error('Banana API returned an invalid puzzle');

    const game = await Game.create({
      user: req.user._id,
      puzzleAnswer: Number(solution),
      image,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });
    res.json({ gameId: String(game._id), image });
  } catch (error) {
    console.error(error);
    res.status(502).json({ error: 'The puzzle service is unavailable right now. Please try again shortly.' });
  }
});

app.post('/api/game/:gameId/answer', requireUser, gameLimiter, async (req, res) => {
  try {
    if (!mongoose.isObjectIdOrHexString(req.params.gameId)) return res.status(400).json({ error: 'Invalid puzzle.' });
    const game = await Game.findOne({ _id: req.params.gameId, user: req.user._id }).select('+puzzleAnswer');
    if (!game) return res.status(404).json({ error: 'That puzzle could not be found.' });
    if (game.completedAt) return res.status(409).json({ error: 'This puzzle has already been completed.' });
    if (game.expiresAt <= new Date()) return res.status(410).json({ error: 'This puzzle has expired. Start a fresh one.' });

    const answerText = String(req.body.answer ?? '').trim();
    if (!/^\d+$/.test(answerText)) return res.status(400).json({ error: 'Enter a whole number as your answer.' });
    const answer = Number(answerText);
    const correct = answer === game.puzzleAnswer;
    const points = correct ? 100 : 0;
    game.answer = answer;
    game.correct = correct;
    game.points = points;
    game.completedAt = new Date();
    await game.save();

    req.user.gamesPlayed += 1;
    if (correct) {
      req.user.gamesWon += 1;
      req.user.score += points;
    }
    await req.user.save();
    res.json({ correct, points, message: correct ? 'That is it — brilliant work!' : 'Not quite — keep your head high.', totalScore: req.user.score });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not check your answer. Please try again.' });
  }
});

app.get('/api/game/history', requireUser, async (req, res) => {
  const games = await Game.find({ user: req.user._id, completedAt: { $ne: null } })
    .sort({ completedAt: -1 })
    .limit(20);
  res.json({ games });
});

app.get('/api/leaderboard', async (req, res) => {
  const players = await User.find({}).sort({ score: -1, gamesWon: -1, name: 1 }).limit(50);
  res.json({ players: players.map(publicUser) });
});

app.get('/api/leaderboard/admin', requireUser, requireAdmin, async (req, res) => {
  const [users, totalGames, totalWins] = await Promise.all([
    User.find({}).sort({ createdAt: -1 }).limit(20),
    Game.countDocuments({ completedAt: { $ne: null } }),
    Game.countDocuments({ correct: true }),
  ]);
  res.json({
    stats: { users: await User.countDocuments(), totalGames, totalWins },
    users: users.map(publicUser),
  });
});

if (isProduction) {
  app.use(express.static(path.join(rootDir, 'dist')));
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api')) return res.status(404).json({ error: 'Endpoint not found.' });
    res.sendFile(path.join(rootDir, 'dist', 'index.html'));
  });
}

app.use((req, res) => res.status(404).json({ error: 'Endpoint not found.' }));

export { app };

if (!JWT_SECRET) {
  console.error('Missing JWT_SECRET environment variable.');
  process.exitCode = 1;
} else if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error('Missing MONGODB_URI environment variable.');
    process.exitCode = 1;
  } else {
    mongoose.connect(mongoUri)
      .then(() => {
        app.listen(process.env.PORT || 3000, () => {
          console.log(`Server listening on port ${process.env.PORT || 3000}`);
        });
      })
      .catch((error) => {
        console.error(`Could not connect to MongoDB: ${error.message}`);
        process.exitCode = 1;
      });
  }
}
