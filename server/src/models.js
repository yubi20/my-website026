import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, minlength: 2, maxlength: 30 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true },
  role: { type: String, enum: ['player', 'admin'], default: 'player' },
  score: { type: Number, default: 0 },
  gamesPlayed: { type: Number, default: 0 },
  gamesWon: { type: Number, default: 0 },
}, { timestamps: true });

userSchema.methods.checkPassword = function (password) {
  return bcrypt.compare(password, this.passwordHash);
};

const gameSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  puzzleAnswer: { type: Number, required: true, select: false },
  image: { type: String, required: true },
  correct: { type: Boolean },
  points: { type: Number, default: 0 },
  answer: { type: Number },
  expiresAt: { type: Date, required: true, index: true },
  completedAt: { type: Date },
}, { timestamps: true });

export const User = mongoose.models.User || mongoose.model('User', userSchema);
export const Game = mongoose.models.Game || mongoose.model('Game', gameSchema);
