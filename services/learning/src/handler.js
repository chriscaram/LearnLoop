import { createHandler } from '@learnloop/shared/http';
import { NUDGE_JOB, runLearningNudges } from './agents/reengagement.js';
import { routes } from './routes.js';

export const handler = createHandler({
  service: 'learning',
  routes,
  jobs: { [NUDGE_JOB]: runLearningNudges },
});