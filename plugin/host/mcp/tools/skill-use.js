'use strict';

const crypto = require('crypto');
const path = require('path');
const { VERB_ANNOTATIONS } = require('../annotations');
const { enforce } = require('../approval-gate');
const { executionFailure } = require('../checkpoint-ops');
const { parseJsxResult } = require('../jsx-result');
const { textResult } = require('../tool-result');
const {
    canonicalJson,
    computeContentHash,
    defaultLibrary,
    normalizeArgs,
    renderText,
} = require('../tool-library');

const definition = {
    name: 'ae_skillUse',
    description: 'List, render, or execute skills, including prompt skills you saved with ae_toolSave.',
    inputSchema: {
        type: 'object',
        properties: {
            name: { type: 'string', description: 'Skill name; omit to list skills.' },
            args: { type: 'object', default: {}, description: 'Skill template arguments.' },
            execute: { type: 'boolean', default: false, description: 'Execute a JSX skill.' },
            include_templates: { type: 'boolean', default: false },
        },
        additionalProperties: false,
    },
    annotations: VERB_ANNOTATIONS.ae_skillUse,
};

function library(deps) {
    if (deps && typeof deps.getToolLibrary === 'function') return deps.getToolLibrary();
    return (deps && deps.toolLibrary) || defaultLibrary();
}

function invalid(message) {
    return { result: textResult({ ok: false, error: message }, true) };
}

function artifactId(record) {
    if (record.artifact) return record.artifact.id;
    return record.source === 'bundled' ? 'builtin:skill:' + record.skill.name
        : 'legacy:' + crypto.createHash('sha256').update(pathText(record.path), 'utf8')
            .digest('hex').slice(0, 24);
}

function touchUsage(store, record) {
    const artifact = record && record.artifact;
    try {
        if (artifact && artifact.source.type !== 'bundled' && artifact.source.type !== 'legacy') {
            store.touchUsage(artifact.id);
        } else if (store && typeof store.touchSkillUsage === 'function') {
            store.touchSkillUsage(record);
        }
    } catch (error) { void error; }
}

function recordUsage(context, deps, record, operation) {
    if (!deps || typeof deps.recordMcpActivity !== 'function') return;
    const session = context && context.session ? context.session : {};
    deps.recordMcpActivity({
        tool: 'ae_skillUse',
        artifactId: artifactId(record),
        operation,
        ok: true,
        transport: 'mcp',
        client: typeof session.clientName === 'string' ? session.clientName : null,
    });
}

function skillPlan(record, args) {
    const skill = record.skill;
    const normalizedArgs = normalizeArgs(skill.args_schema, args);
    const contentHash = record.artifact ? record.artifact.contentHash : computeContentHash(
        skill.template_type === 'jsx' ? 'jsx' : 'prompt-skill', skill.template, skill.args_schema,
    );
    const resolvedArtifactId = artifactId(record);
    const payload = {
        artifactId: resolvedArtifactId,
        contentHash,
        operation: 'execute',
        normalizedArgs,
        normalizedTarget: {},
        dependencyHashes: [],
        risk: 'destructive',
    };
    const plan = Object.assign({ name: skill.name }, payload);
    plan.planHash = crypto.createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
    return plan;
}

function pathText(filePath) {
    return path.resolve(filePath).normalize('NFC');
}

function assertSkillPlanCurrent(store, plan) {
    const record = store.resolveSkill(plan.artifactId);
    const current = skillPlan(record, plan.normalizedArgs);
    if (record.skill.template_type !== 'jsx' || current.name !== plan.name
        || current.planHash !== plan.planHash || current.contentHash !== plan.contentHash) {
        throw new Error('skill changed after approval');
    }
    return { ...current, record };
}

async function call(args, context, deps) {
    if (args.name === undefined) {
        if (args.execute === true) return invalid('`name` is required when `execute` is true');
        try {
            const includeTemplates = args.include_templates === true;
            const store = library(deps);
            const usage = store.readSkillUsage?.();
            return {
                result: textResult({
                    ok: true,
                    skills: store.listSkills().map(function (record) {
                        return store.skillMeta(record, includeTemplates, usage);
                    }),
                }),
            };
        } catch (error) {
            return invalid(error && error.message ? error.message : String(error));
        }
    }
    if (typeof args.name !== 'string' || !args.name) return invalid('`name` must be a non-empty string');
    if (args.args !== undefined && (args.args === null || typeof args.args !== 'object'
        || Array.isArray(args.args))) {
        return invalid('`args` must be an object');
    }
    if (args.execute !== undefined && typeof args.execute !== 'boolean') {
        return invalid('`execute` must be a boolean');
    }
    try {
        const store = library(deps);
        const record = store.resolveSkill(args.name);
        const normalizedArgs = normalizeArgs(record.skill.args_schema, args.args || {});
        const rendered = renderText(
            record.skill.template,
            normalizedArgs,
            record.skill.template_type === 'prompt',
        );
        if (args.execute !== true) {
            touchUsage(store, record);
            recordUsage(context, deps, record, 'render');
            return {
                result: textResult({
                    ok: true,
                    name: record.skill.name,
                    template_type: record.skill.template_type,
                    rendered,
                }),
            };
        }
        if (record.skill.template_type !== 'jsx') {
            return invalid('prompt skills are render-only; only jsx skills can be executed');
        }
        if (!deps || typeof deps.executeJsx !== 'function') return invalid('JSX execution is unavailable');
        const plan = skillPlan(record, normalizedArgs);
        const denied = await enforce('ae_skillUse', Object.assign({}, context, {
            arguments: { name: record.skill.name, args: plan.normalizedArgs, plan_hash: plan.planHash },
        }), deps);
        if (denied) return { result: textResult(denied, true) };
        const current = assertSkillPlanCurrent(store, plan);
        const fresh = current.record;
        const execution = await deps.executeJsx({
            code: renderText(fresh.skill.template, current.normalizedArgs, false),
            undoGroup: 'Tool Library: ' + fresh.skill.name,
            timeoutMs: 60000,
            client: context.session.clientName,
            nativeProjectGraphEffect: 'invalidate',
        });
        if (!execution || !execution.payload || execution.payload.ok !== true) {
            return { result: textResult(executionFailure(execution), true) };
        }
        const parsed = parseJsxResult(execution.payload.result);
        if (parsed && parsed.ok === false) return { result: textResult(parsed, true) };
        touchUsage(store, fresh);
        recordUsage(context, deps, fresh, 'use');
        return { result: textResult(parsed, parsed && parsed.ok === false) };
    } catch (error) {
        return invalid(error && error.message ? error.message : String(error));
    }
}

module.exports = { definition, call, skillPlan, assertSkillPlanCurrent };
