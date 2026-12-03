import { createFileRoute } from '@tanstack/react-router';
import { pageHead } from '../../components/marketing/F0n';
import { LegalBody } from '../../features/marketing/p8/pages';

export const Route = createFileRoute('/(marketing)/privacy-policy')({
  head: () =>
    pageHead(
      'Privacy Policy',
      'How the Spindle website and dashboard handle information, and what the full policy will cover.',
      '/privacy-policy',
    ),
  component: () => <LegalBody slug="privacy-policy" />,
});
