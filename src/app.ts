import express, { type Express, type Request, type Response } from 'express';
import cors from 'cors';
import connection from './dbconn.ts';
import { ensureSchema } from './initSchema.ts';
import { authRouter } from './auth.ts';
import { staffRouter, rolesRouter } from './staff.ts';
import { availabilityRouter } from './availability.ts';
import { rostersRouter, shiftsRouter, rotaRouter } from './rosters.ts';
import { staffingRouter } from './staffing.ts';
import { ensureAdmin } from './seedAdmin.ts';

const app: Express = express();

app.use(express.json());    // parses JSON bodies into req.body

// Lets the frontend on another site (e.g. https://rosterapp.amplify.app) call this API.
// Only the origins listed in CORS_ORIGINS are allowed; unset = same-site only (local dev uses Vite's proxy).
// No cookies are involved: the Cognito token travels in the Authorization header.
const corsOrigins = (process.env.CORS_ORIGINS ?? '').split(',').map(o => o.trim()).filter(Boolean);
if (corsOrigins.length > 0) {
  app.use(cors({ origin: corsOrigins, allowedHeaders: ['Authorization', 'Content-Type'] }));
}

app.get('/', (req: Request, res: Response) => {
  res.send(connection ? 'Connected to MySQL database' : 'Not connected to MySQL database');
});

app.use('/api/auth', authRouter);
app.use('/api/staff', staffRouter);
app.use('/api/roles', rolesRouter);
app.use('/api/availability', availabilityRouter);
app.use('/api/rosters', rostersRouter);
app.use('/api/shifts', shiftsRouter);
app.use('/api/rota', rotaRouter);
app.use('/api/staffing', staffingRouter);

try {
  await ensureSchema();
  await ensureAdmin();
} catch (error) {
  console.error('Error during startup:', error);
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => console.log(`API listening on http://localhost:${PORT}`));
