// Builders for the JSON Alexa sends to a skill, shared by the unit tests and the end-to-end run.

export const TEST_SKILL_ID = 'amzn1.ask.skill.00000000-test-test-test-000000000001';
export const TEST_USER_ID = 'amzn1.ask.account.TESTUSER';

let counter = 0;

/**
 * @param {object} request  the inner `request` object (type, intent, ...)
 * @param {{ attributes?: object, newSession?: boolean, skillId?: string, userId?: string, now?: number, locale?: string, withApi?: boolean }} [opts]
 */
export function envelope(request, opts = {}) {
  counter += 1;
  const skillId = opts.skillId ?? TEST_SKILL_ID;
  const userId = opts.userId ?? TEST_USER_ID;
  const application = { applicationId: skillId };
  const user = { userId };
  return {
    version: '1.0',
    session: {
      new: opts.newSession ?? false,
      sessionId: 'amzn1.echo-api.session.test',
      application,
      attributes: opts.attributes ?? {},
      user,
    },
    context: {
      System: {
        application,
        user,
        device: { deviceId: 'amzn1.ask.device.TEST', supportedInterfaces: {} },
        ...(opts.withApi === false ? {} : { apiEndpoint: 'https://api.amazonalexa.com', apiAccessToken: 'test-api-access-token' }),
      },
    },
    request: {
      requestId: `amzn1.echo-api.request.${counter}`,
      timestamp: new Date(opts.now ?? Date.now()).toISOString(),
      locale: opts.locale ?? 'en-US',
      ...request,
    },
  };
}

export const launch = (opts = {}) => envelope({ type: 'LaunchRequest' }, { newSession: true, ...opts });

/** @param {string} name  @param {Record<string, string>} [slots]  slot name -> spoken value */
export function intent(name, slots = {}, opts = {}) {
  const filled = Object.fromEntries(Object.entries(slots).map(([slot, value]) => [slot, { name: slot, value, confirmationStatus: 'NONE' }]));
  return envelope({ type: 'IntentRequest', dialogState: 'STARTED', intent: { name, confirmationStatus: 'NONE', slots: filled } }, opts);
}

/** What the user says while the skill is listening: Alexa hands it over as ChatIntent's free-text slot. */
export const say = (words, opts = {}) => intent('ChatIntent', { query: words }, opts);

export const sessionEnded = (opts = {}) => envelope({ type: 'SessionEndedRequest', reason: 'USER_INITIATED' }, opts);

/** The plain text of a skill response's speech. */
export function speechOf(response) {
  return String(response?.response?.outputSpeech?.ssml ?? '')
    .replace(/<break[^>]*\/>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}
