import { createHandler } from '@learnloop/shared/http';
import { NUDGE_JOB, nudgeInactiveLearners } from './agents/nudgeInactiveLearners.js';
import { routes } from './routes.js';

export const handler = createHandler({
  service: 'learning',
  routes,
  jobs: { [NUDGE_JOB]: nudgeInactiveLearners },
});