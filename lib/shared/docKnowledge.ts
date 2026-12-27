// Реэкспорт общей логики документов для Next.js-роутов.
// Канон лежит в supabase/functions/_shared/docKnowledge.ts, чтобы ту же
// реализацию использовала Edge Function doc-process без дублирования.
export * from '../../supabase/functions/_shared/docKnowledge';
