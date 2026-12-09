"""One manufacturing operation instance -> one controlled billing decision."""
import hashlib
import json
import unicodedata

from .packaging_part_route_match import is_external_part

BUSINESS_PART_PROCESS_SCOPE = 'business_part/1'


def is_whole_part_process(record):
    """Legacy unsplit plans remain reusable; portion plans are not whole-part processes."""
    scope = record.get('process_scope')
    return (scope in (None, '', BUSINESS_PART_PROCESS_SCOPE)
            and not record.get('sections')
            and not any(s.get('section_id') or s.get('section_name')
                        for s in (record.get('plan') or {}).get('steps') or []))

ALIASES = {
    'UV印刷':'PKG-C-PRINT-UV',
    '覆膜':'PKG-C-LAMINATION','覆哑膜':'PKG-C-LAMINATION',
    '烫金':'PKG-C-HOT-STAMP-FLAT', '机裱':'PKG-C-MOUNTING',
    '面纸模切':'PKG-C-DIE-CUT','模切':'PKG-C-DIE-CUT',
    'V槽':'PKG-C-V-GROOVE','V 槽开槽':'PKG-C-V-GROOVE','V槽开槽':'PKG-C-V-GROOVE',
    '胶水':'PKG-C-GLUE', '手裱':'PKG-C-LABOR', '组装':'PKG-C-LABOR',
    '包盒':'PKG-C-LABOR','检验':'PKG-C-LABOR','清洁包装':'PKG-C-LABOR',
}

_EQUIVALENT_OPERATIONS = {
    '啤切': '模切', '面纸啤切': '面纸模切',
    '纸张机裱': '机裱', '自动机裱': '机裱',
    '纸张覆膜': '覆膜', '哑膜覆合': '覆哑膜',
}
_DISTINCT_CATEGORIES = {
    '丝印': 'silk_screen', '上光': 'varnish', '击凸': 'emboss_deboss',
    '击凹': 'emboss_deboss', '压凹凸': 'emboss_deboss', '烫金': 'hot_stamp_flat',
    '开料': 'cutting', '热压成型': 'forming', '修边': 'trimming',
}


def _operation_key(name):
    return ''.join(unicodedata.normalize('NFKC', str(name or '')).casefold().split())


def _named_formula(name):
    key = _operation_key(name)
    for alias, canonical in _EQUIVALENT_OPERATIONS.items():
        if _operation_key(alias) == key:
            return ALIASES[canonical]
    return next((code for alias, code in ALIASES.items() if _operation_key(alias) == key), '')


def recommend_formula(step, lookup=None):
    """Find a catalog formula for an internal trial without editing the confirmed operation."""
    from . import packaging_cost

    name = step.get('step_name') or step.get('name') or ''
    operation = _operation_key(name)
    direct = _named_formula(name)
    if direct:
        return {'formula_code': direct, 'source': 'operation_name', 'reason': str(name)}

    distinct = next((category for marker, category in _DISTINCT_CATEGORIES.items()
                     if _operation_key(marker) in operation), '')

    def usable(code):
        if not isinstance(code, str) or not code.startswith('PKG-C-') or code in ('PKG-C-LABOR', 'PKG-C-MATERIAL'):
            return False
        entry = packaging_cost.FORMULA_CATALOG.get(code) or {}
        return bool(entry) and (not distinct or entry['cost_category'] == distinct)

    lookup = lookup or {}
    operation_code = str(step.get('operation_code') or '').strip()
    reference_formulas = {}
    if lookup.get('status') not in ('unavailable', 'external'):
        for route in (lookup.get('reference_routes') or []) + (lookup.get('routes') or []):
            for reference in route.get('steps') or []:
                reference_name = reference.get('operation_name') or reference.get('step_name') or reference.get('name')
                same_code = operation_code and str(reference.get('operation_code') or '').strip() == operation_code
                if not (same_code or (operation and _operation_key(reference_name) == operation)):
                    continue
                code = reference.get('formula_code') or _named_formula(reference_name)
                if usable(code):
                    reference_formulas[code] = str(reference_name or operation_code)
    if len(reference_formulas) == 1:
        code, reference_name = next(iter(reference_formulas.items()))
        return {'formula_code': code, 'source': 'reference_operation', 'reason': reference_name}
    if len(reference_formulas) > 1:
        return {'source': 'reference_conflict', 'reason': '同一工序的参考公式不一致'}

    suggestion = (step.get('cost_parameters') or {}).get('billing_suggestion') or {}
    if not isinstance(suggestion, dict):
        return {}
    code = suggestion.get('formula_code')
    reason = str(suggestion.get('reason') or '').strip()[:240]
    if reason and usable(code):
        return {'formula_code': code, 'source': 'ai_recommendation', 'reason': reason}
    return {}


def billing(step):
    from . import packaging_cost as cost
    name = str(step.get('step_name') or step.get('name') or '').strip()
    code = str(step.get('formula_code') or ALIASES.get(name) or '')
    entry = cost.FORMULA_CATALOG.get(code)
    if not code.startswith('PKG-C-') or code == 'PKG-C-MATERIAL':
        entry = None
    return {'formula_code':code, 'cost_category':entry['cost_category'] if entry else cost.STEP_CATEGORY_MAP.get(name,''),
            'includes_labor':bool(entry and code not in ('PKG-C-LABOR','PKG-C-MATERIAL','PKG-C-GLUE')),
            'gap':'' if entry else 'process_formula_missing'}

def fingerprint(records):
    return hashlib.sha256(json.dumps(records,sort_keys=True,ensure_ascii=False,
                                    default=str).encode()).hexdigest()

def expand(records, *, templates=None, box_type_code=""):
    """一条工艺结论 → 受控计费步（Spec `packaging-process-instances`）。

    给了 `templates` 才对**库内对不上**的件补缺工时（Spec
    `packaging-cost-estimate-missing-params.md` §2.3）：精确命中的件、已有时工的步一字不改。
    """
    steps=[]
    for record in records:
        if not is_whole_part_process(record):
            raise ValueError('process_scope_changed')
        groups=[{'plan':record.get('plan') or {},'section_id':'',
                 'section_name':'','quantity':record.get('usage_qty',1)}]
        for group in groups:
            for source in (group.get('plan') or {}).get('steps') or []:
                name=str(source.get('name') or source.get('step_name') or '')
                prefix=str(group.get('section_name') or '')+' · '
                if group.get('section_name') and name.startswith(prefix):
                    name=name[len(prefix):]
                parameters=dict(record.get('cost_parameters') or {})
                parameters.update(group.get('cost_parameters') or {})
                parameters.update(source.get('cost_parameters') or {})
                step={'step_no':10*(len(steps)+1),'step_name':name,'rank':len(steps),
                      'part_code':record['part_code'],'section_id':group.get('section_id') or '',
                      'operation_code':source.get('operation_code') or '',
                      'original_step_no':source.get('step_no'),
                      'formula_code':source.get('formula_code') or '',
                      'usage_qty':group.get('quantity',record.get('usage_qty',1)),
                      'usage_assumed':bool(record.get('usage_assumed')),
                      'cost_parameters':parameters,'standard_seconds':source.get('standard_seconds'),
                      'time_source':source.get('time_source') or ('provided_standard' if source.get('standard_seconds') is not None else 'unknown'),
                      'needs_standard_time':False,'workstation':source.get('workstation') or '',
                      'work_content':source.get('description') or name,'parallel_ok':0,
                      'source':record.get('process_origin') or 'model_recommendation',
                      'source_ref':record.get('record_hash') or fingerprint(record),
                      'depends_on':steps[-1]['step_no'] if steps else None}
                step.update(billing(step))
                if templates:
                    from . import packaging_process_estimate
                    packaging_process_estimate.fill_step(
                        step, name=name, lookup=record.get('lookup'), templates=templates,
                        box_type_code=box_type_code, part_code=record.get('part_code') or '')
                step['needs_standard_time']=(step['formula_code']=='PKG-C-LABOR' and step['standard_seconds'] is None)
                steps.append(step)
    return steps

def collect(project_id, document=None):
    from . import packaging_parts
    from . import packaging_layout
    doc=packaging_layout.active_business_document(document if document is not None else (packaging_parts.load_business_parts(project_id) or {}))
    rows=doc.get('business_parts') or []
    records=[]
    missing=[]
    has_saved_result=False
    for row in rows:
        reference=packaging_parts.business_part_reference_block(row)
        # 外购口径只允许有一处（Spec §2.6）：引用 `packaging_part_route_match.is_external_part`。
        if is_external_part(dict(row, reference=reference)):
            continue
        code=str(row.get('business_part_code') or '')
        if not code:
            continue
        record=packaging_parts.load_part_process(project_id,code) or {}
        has_saved_result |= bool(record.get('plan'))
        if not (record.get('plan') or {}).get('steps'):
            missing.append(code)
            continue
        if not is_whole_part_process(record):
            missing.append(code)
            continue
        # Retain historical results, but do not use the old mechanical fallback for packaging billing.
        plans = [record.get('plan') or {}] + [section.get('plan') or {} for section in record.get('sections') or []]
        if any(plan.get('part_class') in ('machining','sheet_metal','welded') for plan in plans):
            missing.append(code)
            continue
        record=dict(record)
        from . import packaging_conclusions
        if (doc.get('business_parts_hash')
                and (record.get('business_part_input_fingerprint') or (
                    record.get('business_parts_hash') and record['business_parts_hash'] != doc['business_parts_hash']))
                and not packaging_conclusions.usable(project_id, record, doc, current_row=row)):
            missing.append(code)
            continue
        record['part_code']=code
        # Do not guess manufacturing dimensions from CAD bbox.
        parameters=dict(record.get('cost_parameters') or {})
        parameters.update(row.get('cost_parameters') or {})
        record['cost_parameters']=parameters
        usage = row.get('usage_qty')
        if usage is None:
            usage = reference.get('quantity')
        if usage is None:
            usage = row.get('quantity')
        record['usage_qty'] = 1 if usage is None else usage
        record['usage_assumed'] = usage is None
        record['business_parts_version'] = doc.get('business_parts_hash') or doc.get('business_parts_id') or ''
        records.append(record)
    return {'records':records,'missing':missing,'hash':fingerprint(records),
            'active':bool(records) or has_saved_result}

def drift(project_id, source_versions):
    if not source_versions.get('part_process_hash'):
        return ''
    try:
        current=collect(project_id)
        return 'part_process_changed' if current['hash'] != source_versions['part_process_hash'] else ''
    except Exception:
        return 'part_process_unavailable'
