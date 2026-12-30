/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'customise',
  labelKey: 'skill.guides.skills',
  label: 'Skills',
  guides: [
    {
      id: 'about',
      questionKey: 'skill.guides.whatAreSkills',
      question: 'What are skills?',
      order: 0,
      answerKey: 'skill.help.about.answer',
      answer:
        "Skills are reusable instruction guides that Po loads on demand for specific tasks.\nPo discovers them from active plugins, shared .claude/skills folders, and your repository's .po/skills folder.",
      keywords: ['instructions', 'catalog', 'guides', 'markdown', 'skills'],
    },
    {
      id: 'use',
      questionKey: 'skill.guides.howDoIUseASkill',
      question: 'How do I use a skill?',
      order: 1,
      answerKey: 'skill.help.use.answer',
      answer:
        'Send /skills to see every skill available in this session.\nSend /skill:name followed by your request to run a specific skill, or simply ask Po to use the right skill for your task.',
      keywords: ['skills', 'invoke', 'slash', 'list', 'command'],
    },
  ],
} as const;
