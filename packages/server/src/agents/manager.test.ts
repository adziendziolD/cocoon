import { describe, expect, it } from 'vitest';
import { agentEnvLayers } from './manager.ts';

describe('agentEnvLayers', () => {
  it('lets service env override project variables, but not the agent type, its credentials or explicit env', () => {
    const env = agentEnvLayers({
      variables: { AWS_ACCESS_KEY_ID: 'from-.env', DATABASE_URL: 'from-.env', A: 'variables' },
      services: { AWS_ACCESS_KEY_ID: 'moto', DATABASE_URL: 'postgresql://sb', B: 'services' },
      profile: { C: 'profile' },
      credentials: { AWS_ACCESS_KEY_ID: 'bedrock' },
      ids: { COCOON_AGENT_ID: 'ag_1' },
      explicit: { C: 'explicit' },
    });
    expect(env).toEqual({ AWS_ACCESS_KEY_ID: 'bedrock', DATABASE_URL: 'postgresql://sb', A: 'variables', B: 'services', C: 'explicit', COCOON_AGENT_ID: 'ag_1' });
  });
});
