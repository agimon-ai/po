/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'work',
  labelKey: 'approval.guides.approvals',
  label: 'Approvals',
  guides: [
    {
      id: 'about',
      questionKey: 'approval.guides.whatAreApprovalRequests',
      question: 'What are approval requests?',
      order: 0,
      answerKey: 'approval.help.about.answer',
      answer:
        'Approval requests pause a sensitive action until you review what Po plans to do and decide.\nPending requests stay open across restarts, and Po can keep working on unrelated tasks while you review.',
      keywords: ['permission', 'pending', 'security', 'confirm', 'gate'],
    },
    {
      id: 'use',
      questionKey: 'approval.guides.howDoIApproveOrRejectARequest',
      question: 'How do I approve or reject a request?',
      order: 1,
      answerKey: 'approval.help.use.answer',
      answer:
        '1. Open the approval card in Activity or on Home.\n2. Inspect the action details, then choose Approve or Reject (you can add feedback when rejecting).\nIf Po updates the request, review the new details before approving.',
      keywords: ['review', 'feedback', 'approve', 'reject', 'phone'],
    },
  ],
} as const;
