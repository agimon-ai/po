/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'access',
  labelKey: 'vault.guides.secrets',
  label: 'Secrets',
  guides: [
    {
      id: 'about',
      questionKey: 'vault.guides.whatDoesTheVaultKeep',
      question: 'What does the vault keep?',
      order: 0,
      answerKey: 'vault.help.about.answer',
      answer:
        'The vault stores passwords, API keys, and sign-in tokens separately from your chat history.\nEntries are encrypted on your device; for the strongest protection, keep OS keychain storage enabled on your host.',
      keywords: ['password', 'credentials', 'api key', 'token', 'vault', 'security'],
    },
    {
      id: 'use',
      questionKey: 'vault.guides.howDoIAttachASecretToAPrompt',
      question: 'How do I attach a secret to a prompt?',
      order: 1,
      answerKey: 'vault.help.use.answer',
      answer:
        '1. Open Secrets from the composer menu to pick a saved secret or create a new one.\n2. Limit which sites or apps Po may enter it into.\n3. Choose Save and attach so Po can use it without printing the value in chat.',
      keywords: ['composer', 'attach', 'login', 'password', 'secret'],
    },
  ],
} as const;
