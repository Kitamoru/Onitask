/**
 * Маршрут /flowboard — тонкий реэкспорт общего экрана доски.
 *
 * Волна В5: экран доски живёт в src/components/flowboard/FlowBoardPage.tsx,
 * потому что его теперь рендерит и корневой маршрут "/" (алиас доски).
 * Сам маршрут /flowboard нужен для прямых ссылок и deep-link вида
 * /flowboard?open_task_id=... — поэтому он остаётся отдельной точкой входа.
 */
export { default } from '@/components/flowboard/FlowBoardPage';
