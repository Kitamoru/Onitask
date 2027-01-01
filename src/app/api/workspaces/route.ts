'use server';

import { NextRequest, NextResponse } from 'next/server';
import { validateTelegramInitData } from '../../../../src/lib/telegram/validate';
import { createServerClient } from '../../../../lib/supabase';
import {
  defaultStoryPointHours,
  normalizeStoryPointsConfig,
  validateStoryPointHours,
} from '@/lib/storyPoints';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';

/**
 * PUT /api/workspaces — Update workspace settings
 * 
 * Algorithm:
 * 1. Verify Telegram initData (timingSafeEqual, A-2)
 * 2. Find profile by telegram_id
 * 3. Verify user has access to this workspace
 * 4. Update workspaces.name (only mutable column on workspaces table)
 * 5. Route additional fields to correct tables:
 *    - workspace_context → workspace_settings.workspace_context
 *    - deadline_signals → workspace_settings.deadline_signals
 *    - external_links → workspace_links (CRUD full refresh)
 *    - story_points_config → workspace_settings.story_points_config
 */
export async function PUT(req: NextRequest) {
  // Guard: require TELEGRAM_BOT_TOKEN to be set
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    console.error('workspaces: TELEGRAM_BOT_TOKEN is not set in environment variables');
    return NextResponse.json(
      { success: false, error: 'server_configuration_error' },
      { status: 500 },
    );
  }

  try {
    const body = await req.json();
    const init_data = body.init_data as string | undefined;
    const workspace_id = body.workspace_id as string | undefined;
    const name = body.name as string | undefined;
    const workspace_context = body.workspace_context as string | undefined;
    const external_links = body.external_links as Array<{ name: string; url: string }> | undefined;
    const deadline_signals = body.deadline_signals as Array<{ value: number; label: string }> | undefined;
    const story_points_config = body.story_points_config as { enabled?: boolean; sprint_enabled?: boolean; values?: number[]; hours_per_sp?: Record<string, string>; reference_tasks?: Record<string, { task_id: string; full_id?: string | null; title?: string | null }> } | undefined;
    const enable_cognitive_budget = body.enable_cognitive_budget as boolean | undefined;
    const doc_kb_enabled = body.doc_kb_enabled as boolean | undefined;

    if (!init_data) {
      return NextResponse.json(
        { success: false, error: 'missing_init_data' },
        { status: 400 },
      );
    }

    if (!workspace_id) {
      return NextResponse.json(
        { success: false, error: 'missing_workspace_id' },
        { status: 400 },
      );
    }

    if (!name) {
      return NextResponse.json(
        { success: false, error: 'missing_name' },
        { status: 400 },
      );
    }

    if (story_points_config) {
      const allowedValues = story_points_config.values ?? [1, 2, 3, 5, 8];
      const rangeError = validateStoryPointHours(story_points_config.hours_per_sp, allowedValues);
      if (rangeError) {
        return NextResponse.json(
          { success: false, error: 'invalid_story_point_range', message: rangeError.message, sp: rangeError.sp, value: rangeError.value },
          { status: 400 },
        );
      }
    }

    // 1. Verify Telegram initData
    const validation = await validateTelegramInitData(init_data, TELEGRAM_BOT_TOKEN);

    if (!validation.valid || !validation.user) {
      return NextResponse.json(
        { success: false, error: validation.error || 'invalid_init_data' },
        { status: 401 },
      );
    }

    const telegramUser = validation.user;
    const supabase = createServerClient();
    const anySupabase = supabase as any;

    // 2. Find profile by telegram_id
    const { data: profileData, error: profileError } = await supabase
      .from('profiles')
      .select('id, telegram_id')
      .eq('telegram_id', Number(telegramUser.id))
      .maybeSingle();

    if (profileError) {
      console.error('workspaces: profile query error', profileError);
      return NextResponse.json(
        { success: false, error: 'database_error' },
        { status: 500 },
      );
    }

    if (!profileData) {
      return NextResponse.json(
        { success: false, error: 'profile_not_found' },
        { status: 404 },
      );
    }

    const profileId = profileData.id as string;

    // 3. Verify user is an ACTIVE owner/admin of this workspace.
    // RLS не помогает: сервисный клиент её обходит, поэтому роль и is_active
    // проверяются в том же запросе (без дополнительных round-trip).
    const { data: workerData, error: workerError } = await supabase
      .from('workers')
      .select('role, is_active')
      .eq('workspace_id', workspace_id)
      .eq('source_id', profileId)
      .maybeSingle();

    if (workerError) {
      console.error('workspaces: worker query error', workerError);
      return NextResponse.json(
        { success: false, error: 'database_error' },
        { status: 500 },
      );
    }

    if (
      !workerData ||
      workerData.is_active !== true ||
      (workerData.role !== 'owner' && workerData.role !== 'admin')
    ) {
      return NextResponse.json(
        { success: false, error: 'forbidden' },
        { status: 403 },
      );
    }

    // 4. Update workspace name (only mutable column on workspaces table)
    // workspaces table has: id, name, slug, plan, task_prefix, created_at
    // slug and task_prefix are immutable, plan is rarely changed
    const { data: updatedWorkspace, error: updateError } = await supabase
      .from('workspaces')
      .update({ name })
      .eq('id', workspace_id)
      .select('id, name, slug, task_prefix')
      .single();

    if (updateError) {
      console.error('workspaces: update error', {
        message: updateError.message,
        details: updateError.details,
        hint: updateError.hint,
        code: updateError.code,
        workspace_id,
      });
      return NextResponse.json(
        { success: false, error: 'workspace_update_failed', details: updateError.message, code: updateError.code },
        { status: 400 },
      );
    }

    if (!updatedWorkspace) {
      return NextResponse.json(
        { success: false, error: 'workspace_update_failed' },
        { status: 500 },
      );
    }

    // Helper: ensure workspace_settings exists, create if not
    async function ensureSettings() {
      const { data: existing } = await anySupabase
        .from('workspace_settings')
        .select('workspace_id')
        .eq('workspace_id', workspace_id)
        .maybeSingle();

      if (!existing) {
        await anySupabase.from('workspace_settings').insert({
          workspace_id,
          story_points_config: { enabled: false },
          enable_cognitive_budget: false,
          velocity_window_days: 7,
          flow_config: {},
          realtime_subscription_level: 'own_tasks',
          data_sharing_level: 'standard',
          mcp_api_keys: {},
          quota_config: {},
          standup_config: {},
          doc_kb_config: {},
          f04_config: {},
        });
      }
    }

    // 4b. Update workspace_settings.workspace_context if provided
    if (workspace_context !== undefined) {
      await ensureSettings();
      const { error: contextError } = await anySupabase
        .from('workspace_settings')
        .update({ workspace_context })
        .eq('workspace_id', workspace_id);
      if (contextError) console.error('workspaces: workspace_context update error', contextError);
    }

    // 4c. Update workspace_settings.deadline_signals if provided
    //     Always include `level` field (amber/red) per migration 007 spec.
    //     Пустой массив = светофор выключен → NULL (deadline_notify_tick
    //     пропускает workspace с NULL). Фикс: раньше off не сохранялся.
    if (deadline_signals !== undefined) {
      await ensureSettings();
      const signalsWithLevel =
        deadline_signals.length > 0
          ? deadline_signals.map((s, idx) => ({
              ...s,
              level: (s as any).level || (idx === 0 ? 'amber' : 'red'),
            }))
          : null;
      const { error: signalsError } = await anySupabase
        .from('workspace_settings')
        .update({ deadline_signals: signalsWithLevel })
        .eq('workspace_id', workspace_id);
      if (signalsError) console.error('workspaces: deadline_signals update error', signalsError);
    }

    // 4d. Manage workspace_links for external_links (full refresh)
    if (external_links !== undefined) {
      // Delete existing links for this workspace
      await anySupabase
        .from('workspace_links')
        .delete()
        .eq('workspace_id', workspace_id);

      // Insert new links — support both { name, url } and { label, url } shapes
      if (external_links.length > 0) {
        const linksToInsert = external_links
          .map((link) => ({
            workspace_id,
            name: (link as any).name || (link as any).label || '',
            url: link.url,
          }))
          .filter((link) => link.name && link.url);

        if (linksToInsert.length > 0) {
          const { error: linksError } = await anySupabase
            .from('workspace_links')
            .insert(linksToInsert);

          if (linksError) {
            console.error('workspaces: external_links insert error', linksError);
            return NextResponse.json(
              { success: false, error: 'links_save_failed', details: linksError.message },
              { status: 400 },
            );
          }
        }
      }
    }

    // 5. Update workspace_settings.story_points_config if provided
    if (story_points_config) {
      await ensureSettings();

      const { data: existingSettings } = await anySupabase
        .from('workspace_settings')
        .select('story_points_config')
        .eq('workspace_id', workspace_id)
        .maybeSingle();

      const existingConfig = (existingSettings as any)?.story_points_config || {};
      const mergedConfig = { ...existingConfig, ...story_points_config };
      const normalizedConfig = normalizeStoryPointsConfig(mergedConfig);
      const persistedReferenceTasks = story_points_config.reference_tasks !== undefined
        ? normalizeStoryPointsConfig(story_points_config).referenceTasks
        : normalizedConfig.referenceTasks;
      const referenceIds = Object.values(persistedReferenceTasks).map((task) => task.task_id);
      const validReferenceTasks: Record<string, { task_id: string; full_id: string; title: string }> = {};
      if (referenceIds.length > 0) {
        if (new Set(referenceIds).size !== referenceIds.length) {
          return NextResponse.json({ success: false, error: 'reference_tasks_must_be_unique' }, { status: 400 });
        }
        const { data: referenceRows, error: referenceError } = await anySupabase
          .from('tasks')
          .select('id, task_number, title')
          .eq('workspace_id', workspace_id)
          .eq('column', 'done')
          .in('id', referenceIds);
        if (referenceError) {
          return NextResponse.json({ success: false, error: 'reference_tasks_validation_failed' }, { status: 400 });
        }
        const rowsById = new Map((referenceRows ?? []).map((task: any) => [task.id, task]));
        if (rowsById.size !== referenceIds.length) {
          return NextResponse.json({ success: false, error: 'reference_tasks_must_be_done_in_workspace' }, { status: 400 });
        }
        for (const [sp, reference] of Object.entries(persistedReferenceTasks)) {
          const row: any = rowsById.get(reference.task_id);
          validReferenceTasks[sp] = {
            task_id: reference.task_id,
            full_id: row.task_number ? `${updatedWorkspace.task_prefix}-${row.task_number}` : reference.full_id ?? reference.task_id,
            title: row.title,
          };
        }
      }

      const persistedConfig = {
        ...mergedConfig,
        values: normalizedConfig.values,
        // Persist standard ranges only when SP is enabled. Turning the feature
        // off preserves the last team calibration for the next re-enable.
        hours_per_sp: normalizedConfig.enabled
          ? { ...defaultStoryPointHours(), ...normalizedConfig.hoursPerSp }
          : (story_points_config.hours_per_sp ?? existingConfig.hours_per_sp ?? {}),
        ...(story_points_config.reference_tasks !== undefined
          ? { reference_tasks: validReferenceTasks }
          : {}),
      };
      const { error: settingsError } = await anySupabase
        .from('workspace_settings')
        .update({ story_points_config: persistedConfig })
        .eq('workspace_id', workspace_id);

      if (settingsError) {
        console.error('workspaces: story_points_config update error', settingsError);
        return NextResponse.json({ success: false, error: 'story_points_config_save_failed' }, { status: 500 });
      }
    }

    // 5b. Update workspace_settings.enable_cognitive_budget if provided
    if (enable_cognitive_budget !== undefined) {
      await ensureSettings();
      const { error: cogError } = await anySupabase
        .from('workspace_settings')
        .update({ enable_cognitive_budget })
        .eq('workspace_id', workspace_id);
      if (cogError) console.error('workspaces: enable_cognitive_budget update error', cogError);
    }

    // 5c. Update workspace_settings.doc_kb_config.enabled if provided
    if (doc_kb_enabled !== undefined) {
      await ensureSettings();
      // Merge with existing doc_kb_config to preserve other fields (max_files, etc.)
      const { data: existingSettings } = await anySupabase
        .from('workspace_settings')
        .select('doc_kb_config')
        .eq('workspace_id', workspace_id)
        .maybeSingle();

      const existingDocConfig = (existingSettings as any)?.doc_kb_config || {};
      const mergedDocConfig = { ...existingDocConfig, enabled: doc_kb_enabled };

      const { error: docError } = await anySupabase
        .from('workspace_settings')
        .update({ doc_kb_config: mergedDocConfig })
        .eq('workspace_id', workspace_id);
      if (docError) console.error('workspaces: doc_kb_config update error', docError);
    }

    return NextResponse.json({
      success: true,
      data: {
        workspace: {
          id: updatedWorkspace.id,
          name: updatedWorkspace.name,
          slug: updatedWorkspace.slug,
          task_prefix: updatedWorkspace.task_prefix,
        },
      },
    });
  } catch (err) {
    console.error('workspaces: unexpected error', err);
    return NextResponse.json(
      { success: false, error: 'internal_error' },
      { status: 500 },
    );
  }
}

/**
 * DELETE /api/workspaces — Delete workspace with cascading cleanup
 * 
 * Only the workspace owner can delete. All related data is cascade-deleted:
 * - tasks, sprints, workers, workspace_settings, workspace_links
 * - workspace_documents + storage files
 * - calendar_events, calendar_connections, bot_telegram_chats
 * - task_relations, enrichments, vector_chunks
 * - agent_events, version_tracking, workspace_task_counters
 * - invite_codes, enrichment_queue entries
 */
export async function DELETE(req: NextRequest) {
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    console.error('workspaces: TELEGRAM_BOT_TOKEN is not set');
    return NextResponse.json(
      { success: false, error: 'server_configuration_error' },
      { status: 500 },
    );
  }

  try {
    const body = await req.json();
    const init_data = body.init_data as string | undefined;
    const workspace_id = body.workspace_id as string | undefined;

    if (!init_data) {
      return NextResponse.json(
        { success: false, error: 'missing_init_data' },
        { status: 400 },
      );
    }

    if (!workspace_id) {
      return NextResponse.json(
        { success: false, error: 'missing_workspace_id' },
        { status: 400 },
      );
    }

    // 1. Verify Telegram initData
    const validation = await validateTelegramInitData(init_data, TELEGRAM_BOT_TOKEN);
    if (!validation.valid || !validation.user) {
      return NextResponse.json(
        { success: false, error: validation.error || 'invalid_init_data' },
        { status: 401 },
      );
    }

    const telegramUser = validation.user;
    const supabase = createServerClient();
    const anySupabase = supabase as any;

    // 2. Find profile by telegram_id
    const { data: profileData } = await supabase
      .from('profiles')
      .select('id')
      .eq('telegram_id', Number(telegramUser.id))
      .maybeSingle();

    if (!profileData) {
      return NextResponse.json(
        { success: false, error: 'profile_not_found' },
        { status: 404 },
      );
    }

    const profileId = profileData.id as string;

    // 3. Check that user is the OWNER of this workspace
    const { data: workerData } = await supabase
      .from('workers')
      .select('role')
      .eq('workspace_id', workspace_id)
      .eq('source_id', profileId)
      .maybeSingle();

    if (!workerData || workerData.role !== 'owner') {
      return NextResponse.json(
        { success: false, error: 'forbidden_owner_required' },
        { status: 403 },
      );
    }

    // 4. Clean up Supabase Storage files for this workspace
    try {
      // Get all documents for this workspace to find storage paths
      const { data: docs } = await supabase
        .from('workspace_documents')
        .select('*')
        .eq('workspace_id', workspace_id);

      if (docs && docs.length > 0) {
        const pathsToDelete: string[] = [];
        for (const doc of docs as any[]) {
          if (doc.storage_path) pathsToDelete.push(doc.storage_path);
          pathsToDelete.push(`${workspace_id}/${doc.filename}`);
        }
        // Delete from storage (ignore errors — files may already be gone)
        await supabase.storage.from('documents').remove(pathsToDelete);
      }
    } catch (storageErr) {
      console.warn('workspaces: storage cleanup failed (non-fatal)', storageErr);
      // Continue — DB deletion will still succeed
    }

    // 5. Delete workspace — CASCADE handles all child tables automatically
    // Tables with ON DELETE CASCADE on workspace_id:
    //   tasks, sprints, workers, workspace_settings, workspace_links,
    //   workspace_documents, column_definitions, task_column_history,
    //   task_relations, enrichments, agent_events,
    //   workspace_context_cache, workspace_task_counters, invite_codes,
    //   calendar_events, calendar_connections, bot_telegram_chats,
    //   task_vector_chunks, enrichment_queue
    const { error: deleteError } = await supabase
      .from('workspaces')
      .delete()
      .eq('id', workspace_id);

    if (deleteError) {
      console.error('workspaces: delete error', deleteError);
      return NextResponse.json(
        { success: false, error: 'delete_failed', details: deleteError.message },
        { status: 500 },
      );
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('workspaces: unexpected error', err);
    return NextResponse.json(
      { success: false, error: 'internal_error' },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  // Guard: require TELEGRAM_BOT_TOKEN to be set
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    console.error('workspaces: TELEGRAM_BOT_TOKEN is not set in environment variables');
    return NextResponse.json(
      { success: false, error: 'server_configuration_error' },
      { status: 500 },
    );
  }

  try {
    const body = await req.json();
    const init_data = body.init_data as string | undefined;
    const name = body.name as string | undefined;
    const slug = body.slug as string | undefined;
    const story_points_config = body.story_points_config as { enabled?: boolean; values?: number[]; sprint_enabled?: boolean; hours_per_sp?: Record<string, string>; reference_tasks?: Record<string, unknown> } | undefined;
    const enable_cognitive_budget = body.enable_cognitive_budget as boolean | undefined;
    const workspace_context = body.workspace_context as string | undefined;
    const external_links = body.external_links as Array<{ name: string; url: string }> | undefined;
    const deadline_signals = body.deadline_signals as Array<{ value: number; label: string }> | undefined;
    const doc_kb_enabled = body.doc_kb_enabled as boolean | undefined;
    const coworking_members = body.coworking_members as Array<{ source_id: string }> | undefined;

    if (!init_data) {
      return NextResponse.json(
        { success: false, error: 'missing_init_data' },
        { status: 400 },
      );
    }

    if (!name || !slug) {
      return NextResponse.json(
        { success: false, error: 'missing_name_or_slug' },
        { status: 400 },
      );
    }

    if (story_points_config) {
      const allowedValues = story_points_config.values ?? [1, 2, 3, 5, 8];
      const rangeError = validateStoryPointHours(story_points_config.hours_per_sp, allowedValues);
      if (rangeError) {
        return NextResponse.json(
          { success: false, error: 'invalid_story_point_range', message: rangeError.message, sp: rangeError.sp, value: rangeError.value },
          { status: 400 },
        );
      }
    }

    // 1. Verify Telegram initData
    const validation = await validateTelegramInitData(init_data, TELEGRAM_BOT_TOKEN);

    if (!validation.valid || !validation.user) {
      return NextResponse.json(
        { success: false, error: validation.error || 'invalid_init_data' },
        { status: 401 },
      );
    }

    const telegramUser = validation.user;
    const supabase = createServerClient();

    // 2. Find profile by telegram_id
    const { data: profileData, error: profileError } = await supabase
      .from('profiles')
      .select('id, telegram_id, display_name, avatar_url')
      .eq('telegram_id', Number(telegramUser.id))
      .maybeSingle();

    if (profileError) {
      console.error('workspaces: profile query error', profileError);
      return NextResponse.json(
        { success: false, error: 'database_error' },
        { status: 500 },
      );
    }

    // If profile doesn't exist, create it
    let profileId: string;
    let displayName: string;

    if (!profileData) {
      profileId = crypto.randomUUID();
      displayName =
        telegramUser.username ||
        [telegramUser.first_name, telegramUser.last_name].filter(Boolean).join(' ') ||
        `User_${telegramUser.id}`;

      const { error: insertError } = await supabase
        .from('profiles')
        .insert({
          id: profileId,
          telegram_id: Number(telegramUser.id),
          display_name: displayName,
          avatar_url: null,
        });

      if (insertError) {
        console.error('workspaces: profile creation error', insertError);
        return NextResponse.json(
          { success: false, error: 'profile_creation_failed' },
          { status: 500 },
        );
      }
    } else {
      profileId = profileData.id as string;
      displayName = profileData.display_name as string;
    }

     // 3. Create workspace (pass owner_id explicitly since service role bypasses auth.uid())
     const { data: workspaceData, error: workspaceError } = await supabase
       .from('workspaces')
       .insert({
         name,
         slug,
         task_prefix: slug.toUpperCase().slice(0, 4),
         owner_id: profileId,
       })
       .select('id, name, slug, task_prefix')
       .single();

     if (workspaceError) {
       console.error('workspaces: workspace creation error', {
         message: workspaceError.message,
         details: workspaceError.details,
         hint: workspaceError.hint,
         code: workspaceError.code,
       });
       // Уникальность slug — понятный пользователю конфликт, а не 500.
       if (workspaceError.code === '23505') {
         return NextResponse.json(
           { success: false, error: 'slug_taken' },
           { status: 409 },
         );
       }
       return NextResponse.json(
         { 
           success: false, 
           error: 'workspace_creation_failed',
           details: workspaceError.message,
           code: workspaceError.code,
         },
         { status: 500 },
       );
     }

     if (!workspaceData) {
        console.error('workspaces: workspace creation returned no data');
        return NextResponse.json(
          { success: false, error: 'workspace_creation_failed', details: 'No data returned' },
          { status: 500 },
        );
      }

      const workspaceId = workspaceData.id as string;

      // 4. Create owner worker record
    const { error: workerError } = await supabase
      .from('workers')
      .insert({
        workspace_id: workspaceId,
        source_id: profileId,
        type: 'human',
        role: 'owner',
        display_name: displayName,
      });

      if (workerError) {
        console.error('workspaces: worker creation error', workerError);
      }

      // 4a. Новая доска сразу становится активной для пользователя: иначе
      // refresh() после создания вернёт старую last_active_workspace_id, и
      // приложение переключится на прежнюю доску вместо только что созданной.
      const { error: activeError } = await supabase
        .from('profiles')
        .update({ last_active_workspace_id: workspaceId })
        .eq('id', profileId);

      if (activeError) {
        console.error('workspaces: set last_active_workspace_id error', activeError);
      }

      // 4b. Add coworking members (colleagues from other boards)
      if (coworking_members && coworking_members.length > 0) {
        // Fetch display_name for each colleague from their existing profiles
        const profileIds = coworking_members.map((m) => m.source_id);
        const { data: profiles } = await supabase
          .from('profiles')
          .select('id, display_name')
          .in('id', profileIds);

        const profilesMap = new Map<string, string>();
        for (const p of (profiles as any[]) || []) {
          profilesMap.set(p.id, p.display_name || '');
        }

        const workersToInsert = coworking_members.map((m) => ({
          workspace_id: workspaceId,
          source_id: m.source_id,
          type: 'human',
          role: 'member',
          display_name: profilesMap.get(m.source_id) || '',
        }));

        const { error: coworkingError } = await supabase
          .from('workers')
          .insert(workersToInsert);

        if (coworkingError) {
          console.error('workspaces: coworking member creation error', coworkingError);
        }
      }

      // 5. Create workspace_settings with form-provided configuration
      const spConfig = story_points_config || { enabled: false };
       const normalizedStoryPoints = normalizeStoryPointsConfig(spConfig);

       // Upsert (not insert): the init_workspace_settings() trigger (migration
      // 078) may have already created the row with defaults during the
      // workspaces INSERT. ON CONFLICT applies this workspace's real config
      // over those defaults. mcp_api_keys was dropped in 042 — do not re-add.
      const { error: settingsError } = await supabase
        .from('workspace_settings')
        .upsert({
          workspace_id: workspaceId,
          story_points_config: {
            enabled: normalizedStoryPoints.enabled,
            sprint_enabled: normalizedStoryPoints.sprintEnabled,
            values: normalizedStoryPoints.values,
            hours_per_sp: normalizedStoryPoints.enabled
            ? { ...defaultStoryPointHours(), ...normalizedStoryPoints.hoursPerSp }
            : (spConfig.hours_per_sp ?? {}),
            reference_tasks: normalizedStoryPoints.referenceTasks,
          },
          enable_cognitive_budget: enable_cognitive_budget ?? false,
          workspace_context: workspace_context ?? null,
          deadline_signals: deadline_signals && deadline_signals.length > 0
            ? deadline_signals.map((s, idx) => ({ ...s, level: (s as any).level || (idx === 0 ? 'amber' : 'red') }))
            : null,
          velocity_window_days: 14,
          flow_config: {},
          realtime_subscription_level: 'own_tasks',
          data_sharing_level: 'standard',
          quota_config: { agent_reserved_pct: 60, human_min_pct: 40 },
          standup_config: { enabled: false, time_utc: '07:00', chat_id: null },
          doc_kb_config: { enabled: doc_kb_enabled ?? true, max_file_bytes: 524288, max_total_bytes: 5242880, max_files: 20 },
          f04_config: {
            skip_min_clarity: 0.85,
            skip_max_complexity: 1,
            correction_sheet_clarity_threshold: 0.70,
            low_clarity_tag_threshold: 0.55,
          },
          updated_at: new Date().toISOString(),
        }, { onConflict: 'workspace_id' });

      if (settingsError) {
        console.error('workspaces: workspace_settings creation error', settingsError);
      }

      // 6. Insert external_links if provided
      if (external_links && external_links.length > 0) {
        const linksToInsert = external_links.map((link) => ({
          workspace_id: workspaceId,
          name: link.name,
          url: link.url,
        }));

        const { error: linksError } = await supabase
          .from('workspace_links')
          .insert(linksToInsert);

        if (linksError) {
          console.error('workspaces: external_links insert error', linksError);
        }
      }

      // 7. Return success
      return NextResponse.json({
        success: true,
        data: {
          workspace: {
            id: workspaceId,
            name,
            slug,
            task_prefix: workspaceData.task_prefix,
          },
        },
      });
  } catch (err) {
    console.error('workspaces: unexpected error', err);
    return NextResponse.json(
      { success: false, error: 'internal_error' },
      { status: 500 },
    );
  }
}