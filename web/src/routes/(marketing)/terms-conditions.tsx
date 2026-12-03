import { createFileRoute } from '@tanstack/react-router';
import { pageHead } from '../../components/marketing/F0n';
import { LegalBody } from '../../features/marketing/p8/pages';

export const Route = createFileRoute('/(marketing)/terms-conditions')({
  head: () =>
    pageHead(
      'Terms & Conditions',
      'Interim terms for the Spindle website, dashboard and API.',
      '/terms-conditions',
    ),
  component: () => <LegalBody slug="terms-conditions" />,
});
