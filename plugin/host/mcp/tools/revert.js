'use strict';

const fs = require('fs');
const path = require('path');
const { textResult } = require('../tool-result');
const { VERB_ANNOTATIONS } = require('../annotations');
const { enforce } = require('../approval-gate');
const { parseJsxResult } = require('../jsx-result');
const { renderTemplate } = require('../template');
const {
    atomicReplace,
    createCheckpoint,
    requireSuccessfulExecution,
    resolveProjectPath,
} = require('../checkpoint-ops');

const CLOSE_TEMPLATE = fs.readFileSync(
    path.resolve(__dirname, '../../../jsx/templates/revert_close.jsx'),
    'utf8',
);
const OPEN_TEMPLATE = fs.readFileSync(
    path.resolve(__dirname, '../../../jsx/templates/revert_open.jsx'),
    'utf8',
);

const definition = {
    name: 'ae_revert',
    description: 'Revert to a previously saved checkpoint by id.',
    inputSchema: {
        type: 'object',
        properties: {
            checkpoint_id: { type: 'string', minLength: 1, description: 'Checkpoint id to revert to.' },
            branch_before_revert: {
                type: 'boolean',
                default: false,
                description: 'If true, require a backup of the current project before closing it. A failed backup aborts the revert.',
            },
        },
        required: ['checkpoint_id'],
        additionalProperties: false,
    },
    annotations: VERB_ANNOTATIONS.ae_revert,
};

async function runTemplate(template, variables, context, deps, phase) {
    const execution = await deps.executeJsx({
        code: renderTemplate(template, variables || {}),
        timeoutMs: 60000,
        client: context.session.clientName,
        nativeProjectGraphEffect: 'invalidate',
        projectRestorePhase: phase,
    });
    return parseJsxResult(requireSuccessfulExecution(execution));
}

function checkpointMeta(store, projectPath, checkpointId) {
    if (typeof store.readMeta === 'function') return store.readMeta(projectPath, checkpointId);
    if (typeof store.list !== 'function') return null;
    const entries = store.list(projectPath, { limit: 10000 });
    return entries.find(function (entry) { return entry.id === checkpointId; }) || null;
}

async function restoreViewer(meta, context, deps) {
    if (!meta || meta.activeCompId === null || meta.activeCompId === undefined) return null;
    const code = '(function(){try{var item=app.project.itemByID('
        + JSON.stringify(Number(meta.activeCompId))
        + ');if(typeof CompItem!=="undefined"&&item instanceof CompItem){item.openInViewer();item.time='
        + JSON.stringify(Number(meta.currentTime) || 0)
        + ';return JSON.stringify({ok:true,viewerRestored:true});}}catch(ignore){}'
        + 'return JSON.stringify({ok:true,viewerRestored:false});})()';
    try {
        const execution = await deps.executeJsx({
            code,
            timeoutMs: 10000,
            client: context.session.clientName,
            nativeProjectGraphEffect: 'preserve',
        });
        const parsed = parseJsxResult(requireSuccessfulExecution(execution));
        return Boolean(parsed && parsed.ok === true && parsed.viewerRestored === true);
    } catch (error) {
        return false;
    }
}

async function revertToCheckpoint(checkpointId, options, context, deps) {
    const input = options || {};
    let stage = 'resolve';
    let closed = false;
    let replaced = false;
    let releaseTarget;
    let branchedFromId = null;
    try {
        const projectPath = input.projectPath === undefined
            ? await resolveProjectPath(context, deps) : input.projectPath;
        if (!projectPath)
            return {
                ok: false,
                reverted: false,
                error: 'cannot revert an unsaved/untitled project; save it first so there is a path to restore',
            };
        const store = deps.getCheckpointStore();
        const checkpoint = store.lookupAep(projectPath, checkpointId);
        if (!checkpoint)
            return {
                ok: false,
                reverted: false,
                error: 'checkpoint not found: ' + checkpointId,
            };
        if (!fs.existsSync(checkpoint))
            return {
                ok: false,
                reverted: false,
                error: 'checkpoint .aep missing: ' + checkpoint,
            };
        const meta = checkpointMeta(store, projectPath, checkpointId);
        if (input.branchBeforeRevert) {
            stage = 'branch';
            // Saving the branch prunes older snapshots, including the target at capacity.
            releaseTarget = store.retain(projectPath, checkpointId);
            const backup = await createCheckpoint(
                { label: 'before-revert-' + checkpointId.slice(0, 8), projectPath }, context, deps,
            );
            if (!backup.ok) {
                return {
                    ok: false, reverted: false, projectClosed: false, stage,
                    error: 'revert aborted: backup failed: ' + backup.error,
                    code: backup.code || 'CHECKPOINT_FAILED', checkpoint: backup,
                    disposition: backup.disposition || 'not_dispatched',
                    ...(backup.saveCompleted !== undefined ? { saveCompleted: backup.saveCompleted } : {}),
                    ...(backup.disposition === 'uncertain' ? { reconciliationRequired: true } : {}),
                };
            }
            branchedFromId = backup.id;
            if (!fs.existsSync(backup.path) || !fs.existsSync(checkpoint)) {
                throw new Error('revert aborted: backup or restore target is missing');
            }
        }
        stage = 'close';
        const close = await runTemplate(CLOSE_TEMPLATE, {}, context, deps, 'close');
        if (!close || close.ok !== true)
            return {
                ok: false,
                reverted: false,
                stage: 'close',
                ...(close && close.disposition ? { disposition: close.disposition, reconciliationRequired: true } : {}),
                error:
                    'revert aborted: close failed: ' +
                    ((close && close.error) || JSON.stringify(close)),
                branchedFromId,
            };
        closed = true;
        stage = 'replace';
        const openVariables = { aep_path: JSON.stringify(String(projectPath).replace(/\\/g, '/')) };
        try {
            (deps.atomicReplace || atomicReplace)(checkpoint, projectPath);
            replaced = true;
        } catch (error) {
            let recoveredOriginal = false;
            try {
                const reopened = await runTemplate(OPEN_TEMPLATE, openVariables, context, deps, 'open');
                recoveredOriginal = Boolean(reopened && reopened.ok);
            } catch (openError) {
                /* reporting below */
            }
            return {
                ok: false,
                reverted: false,
                stage: 'replace',
                error:
                    'revert failed during restore: ' +
                    (error && error.message ? error.message : String(error)),
                recoveredOriginal,
                projectClosed: recoveredOriginal ? false : null,
                ...(!recoveredOriginal ? { disposition: 'uncertain', reconciliationRequired: true } : {}),
                branchedFromId,
            };
        }
        stage = 'reopen';
        const opened = await runTemplate(OPEN_TEMPLATE, openVariables, context, deps, 'open');
        if (!opened || opened.ok !== true)
            return {
                ok: false,
                reverted: true,
                stage: 'reopen',
                projectClosed: null, disposition: 'uncertain', reconciliationRequired: true,
                error:
                    'checkpoint restored but reopen failed: ' +
                    ((opened && opened.error) || JSON.stringify(opened)),
                branchedFromId,
            };
        const result = {
            ok: true,
            reverted: true,
            openedPath: opened.openedPath,
            restoredTo: projectPath,
            branchedFromId,
        };
        const viewerRestored = await restoreViewer(meta, context, deps);
        if (viewerRestored === false) result.viewerRestored = false;
        return result;
    } catch (error) {
        const uncertain = closed || (stage === 'close' && error.disposition !== 'not_dispatched')
            || (stage === 'branch' && error.disposition === 'uncertain');
        return {
            ok: false,
            reverted: replaced,
            stage,
            projectClosed: closed || stage === 'close' ? null : false,
            ...(branchedFromId ? { branchedFromId } : {}),
            ...(stage === 'branch' ? { code: error.code || 'CHECKPOINT_FAILED' } : {}),
            ...(uncertain
                ? { disposition: 'uncertain', reconciliationRequired: true }
                : { disposition: 'not_dispatched' }),
            error: error && error.message ? error.message : String(error),
        };
    } finally {
        if (releaseTarget) releaseTarget();
    }
}

async function call(args, context, deps) {
    if (typeof args.checkpoint_id !== 'string' || !args.checkpoint_id)
        return {
            result: textResult({ ok: false, error: '`checkpoint_id` must be a non-empty string' }, true),
        };
    if (args.branch_before_revert !== undefined && typeof args.branch_before_revert !== 'boolean')
        return { result: textResult({ ok: false, error: '`branch_before_revert` must be a boolean' }, true) };
    const denied = await enforce('ae_revert', Object.assign({}, context, { arguments: args }), deps);
    if (denied) return { result: textResult(denied, true) };
    const result = await revertToCheckpoint(
        args.checkpoint_id,
        { branchBeforeRevert: args.branch_before_revert === true },
        context,
        deps,
    );
    return { result: textResult(result, result.ok !== true) };
}

module.exports = {
    definition,
    call,
    revertToCheckpoint,
    _atomicReplace: atomicReplace,
};
