import { Router } from 'express';
import { approvalsRouter } from './approvals';
import { authRouter } from './auth';
import { connectorsRouter } from './connectors';
import { dashboardRouter } from './dashboard';
import { mcpRouter } from './mcp';
import { oauthRouter, wellKnownRouter } from './oauth';
import { projectsRouter } from './projects';

/** Stable compatibility surface. Existing unversioned routes remain supported. */
export const v1Router = Router();
v1Router.use('/auth', authRouter);
v1Router.use('/dashboard', dashboardRouter);
v1Router.use('/projects', projectsRouter);
v1Router.use('/connectors', connectorsRouter);
v1Router.use('/approvals', approvalsRouter);
v1Router.use('/oauth', oauthRouter);
v1Router.use('/.well-known', wellKnownRouter);
v1Router.use('/mcp', mcpRouter);
