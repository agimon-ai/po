/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'build',
  labelKey: 'ios.guides.iOS',
  label: 'iOS',
  guides: [
    {
      id: 'about',
      questionKey: 'ios.guides.whatCanPoDoWithIOSApps',
      question: 'What can Po do with iOS apps?',
      order: 0,
      answerKey: 'ios.help.about.answer',
      answer:
        'Po can reserve an iOS simulator, install and launch your app, inspect screen elements, tap through flows, take screenshots, and read device logs.\nThis requires a macOS host with Xcode and an installed iOS simulator runtime.',
      keywords: ['simulator', 'xcode', 'iphone', 'ipad', 'mobile', 'macos'],
    },
    {
      id: 'use',
      questionKey: 'ios.guides.howDoITryMyAppInASimulator',
      question: 'How do I try my app in a simulator?',
      order: 1,
      answerKey: 'ios.help.use.answer',
      answer:
        '1. Ask Po to start a simulator, install your built app, and test a flow.\n2. Choose View screen in Activity to watch the simulator live.\n3. Ask Po to release the simulator when you are done.',
      keywords: ['testing', 'screen', 'simulator', 'ios', 'screenshots'],
    },
    {
      id: 'builds',
      questionKey: 'ios.guides.howDoIShareABuildOrUseMyIPhone',
      question: 'How do I share a build or use my iPhone?',
      order: 2,
      answerKey: 'ios.help.builds.answer',
      answer:
        '1. When Po registers a build for this session, open the iOS tab. In Po on the web, download it or copy a link; in the Po app, use Share build link. Links expire in 10 minutes. Sharing needs remote access turned on for this computer.\n2. Sharing a link is not installing. Ask Po to install a build.\n3. To let Po use a connected iPhone, tick Available to Po in Settings, iOS, and press Save. Saved changes take effect when the iOS service restarts.\n4. Po still asks for your approval each time it uses a phone. Excluding a phone does not end a session that already holds it.',
      keywords: ['build', 'ipa', 'share', 'download', 'iphone', 'device'],
    },
  ],
} as const;
