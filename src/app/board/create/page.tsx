import { BoardOnboardingFlow } from '@/components/onboarding/BoardOnboardingFlow';

/**
 * /board/create — облегчённый онбординг любой новой доски:
 * название + авто-префикс + голосовой/текстовый контекст → саммари и настройки.
 * Полная ручная форма осталась на /board/create/manual.
 */
export default function CreateBoardPage() {
  return <BoardOnboardingFlow />;
}
