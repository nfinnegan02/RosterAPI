import express, { type Express, type Request, type Response } from 'express';
import cors from 'cors';
import connection from './dbconn.ts';
import { authRouter } from './auth.ts';
import { staffRouter, rolesRouter } from './staff.ts';
import { availabilityRouter } from './availability.ts';
import { rostersRouter, shiftsRouter, rotaRouter } from './rosters.ts';
import { staffingRouter } from './staffing.ts';

/**
 * Builds the Express app with every route, without starting it.
 * app.ts starts it for real; the tests start their own copy on a spare port.
 */
export function createApp(): Express {
  const app = express();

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

  return app;
}
