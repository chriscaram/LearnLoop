import { createHandler } from '@learnloop/shared/http';
import { RE_ENGAGE_JOB, reEngageLearners } from './agents/reEngageLearners.js';
import { oversightRoutes } from './agents/outreachOversight.js';
import { routes } from './routes.js';

export const handler = createHandler({
  service: 'admin',
  routes: [...routes, ...oversightRoutes],
  jobs: { [RE_ENGAGE_JOB]: (now) => reEngageLearners(now) },
});