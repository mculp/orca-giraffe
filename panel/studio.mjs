import { adoptPrId, continuationPreview, copy, declared, defaultPlacement, duplicate, entry, isBuiltin, isLossyReparent, kinds, layout, locate, prerequisiteChanges, prune, restoreStage, saveSample, scopes, stages, tidy, uuid, writable } from './studio-model.mjs'
import { drawStudio, wire } from './studio-view.mjs'
import { ExportError, exportChoices } from './workflow-yaml.mjs'
import { annotate, optionsFrom, reuseFrom, settingsFrom, toolFrom } from './studio-fields.mjs'

export class Studio {
  constructor(root, { host, preview, library, id, repository, target, returnLabel, close }) {
    Object.assign(this, { root, host, preview, library, id, repository, repositoryKey: target, returnLabel, close })
    root.onclick = event => {
      event.stopPropagation()
      const button = event.target.closest('button[data-action]')
      if (!button || this.busy) return
      this.action(button.dataset.action, button.dataset.value)
    }
    root.onsubmit = event => {
      event.preventDefault()
      event.stopPropagation()
      if (!this.busy) this.apply(new FormData(event.target))
    }
    root.onchange = event => this.updateFields(event.target)
    root.oninput = event => this.refresh(event.target)
    root.onkeydown = event => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        event.preventDefault()
        if (!this.busy) this.back()
      }
    }
    this.resize = new ResizeObserver(() => wire(this))
    this.resize.observe(root)
    void this.open()
  }

  async request(name, input = {}, timeoutMs = 20000) {
    let reply
    try { reply = await this.host.request('runs.' + name, this.repositoryKey ? { ...input, target: this.repositoryKey } : input, { timeoutMs }) }
    catch { throw new Error('Could not reach Giraffe. Check the library before saving again.') }
    if (reply?.error) throw Object.assign(new Error(reply.error), { code: reply.code, location: reply.location })
    return reply
  }

  // The server's verdict on the current draft replaces the local one: its plan, its error and its prerequisite preview.
  async verify(draft) {
    if (this.preview) return
    const token = this.token
    try {
      const { preview, ...plan } = await this.request('validate_workflow', { template: draft })
      if (token !== this.token) return
      this.plan = plan
      this.changes = preview?.changes || this.changes
      this.invalid = null
    } catch (error) {
      if (token !== this.token || error.code !== 'workflow') return
      this.invalid = { message: error.message, location: error.location }
    }
    if (this.root.isConnected && this.mode === 'diagram') drawStudio(this)
  }

  async open() {
    this.show('loading')
    try {
      if (!this.preview) this.library = await this.request('workflows')
      if (!this.root.isConnected) return
      this.load(this.id)
    } catch (error) {
      this.error = error.message
      this.show('error')
    }
  }

  load(id, mode = 'diagram') {
    const record = entry(this.library, id) || this.library.entries[0]
    this.id = record.template.id
    this.draft = copy(record.template)
    this.plan = record.plan
    this.original = JSON.stringify(this.draft)
    this.past = []
    this.future = []
    this.error = null
    this.saved = false
    this.conflict = false
    this.invalid = null
    this.changes = []
    this.token = (this.token || 0) + 1
    this.show(mode)
  }

  get dirty() { return JSON.stringify(this.draft) !== this.original }

  show(mode, focus = '') {
    this.mode = mode
    if (!this.root.isConnected) return
    drawStudio(this)
    window.scrollTo(0, 0)
    const target = focus && [...this.root.querySelectorAll('[data-value]')].find(b => b.dataset.value === focus)
    if (target) {
      target.scrollIntoView({ block: 'center', behavior: 'instant' })
      target.focus({ preventScroll: true })
    } else {
      const heading = this.root.querySelector('h1, .wf-heading strong')
      heading?.setAttribute('tabindex', '-1')
      heading?.focus({ preventScroll: true })
    }
  }

  exit(use = false) {
    this.resize.disconnect()
    this.close(this.library, use ? this.draft.id : null)
  }

  back() {
    if (['loading', 'error'].includes(this.mode)) return this.exit()
    if (this.mode === 'diagram') {
      if (this.dirty) return this.confirmDiscard(() => this.exit())
      return this.exit()
    }
    this.error = null
    this.show('diagram', this.selected)
  }

  confirmDiscard(next) {
    this.discard = next
    this.show('discard')
  }

  change(next, focus, history = true) {
    let plan
    this.token = (this.token || 0) + 1
    try { plan = layout(this.library, next) }
    catch (error) {
      if (!error.graph) return this.errorMessage(error.message)
      // A broken graph is kept so it can be fixed in place. It is marked where it breaks and cannot be saved.
      this.record(next, history)
      this.invalid = { message: error.message, location: error.location }
      this.changes = []
      this.error = null
      this.saved = false
      return this.show('diagram', focus)
    }
    this.record(next, history)
    this.plan = plan
    this.invalid = null
    this.changes = prerequisiteChanges(this.library, next, plan)
    this.error = null
    this.saved = false
    this.show('diagram', focus)
    void this.verify(next)
  }

  record(next, history) {
    if (history) {
      this.past.push(this.draft)
      this.past = this.past.slice(-40)
      this.future = []
    }
    this.draft = next
  }

  // Every choice comes from the saved workflow, so there is nothing to export while the draft has changes.
  async openExport() {
    this.exporting = { choices: null, kind: 'workflow', step: 'choose', saved: null, copied: null, error: null }
    this.busy = true
    this.show('export')
    const { exporting } = this
    try {
      const reply = this.preview ? { revision: null, choices: exportChoices(this.library, this.draft.id, { builtin: isBuiltin }) }
        : await this.request('export_workflow', { id: this.draft.id }, 30000)
      const usable = reply.choices.find(choice => !choice.error) || reply.choices[0]
      Object.assign(exporting, { choices: reply.choices, revision: reply.revision, kind: usable.kind })
    } catch (error) {
      if (!(error instanceof ExportError) && this.preview) throw error
      exporting.error = error.message
    }
    finally {
      this.busy = false
      if (this.exporting === exporting) this.show('export')
    }
  }

  async saveExport() {
    const { exporting } = this
    const choice = exporting.choices.find(item => item.kind === exporting.kind)
    if (this.preview || choice.error) return
    Object.assign(exporting, { error: null, busy: true })
    this.busy = true
    drawStudio(this)
    try {
      const reply = await this.request('export_workflow',
        { id: this.draft.id, destination: choice.kind, revision: exporting.revision }, 45000)
      this.library = reply.library
      if (reply.target) this.repositoryKey = reply.target
      // The repository workflow now does this work; the saved copy would add its steps on top of it.
      this.load(choice.kind === 'config' ? 'default' : this.draft.id, 'export')
      Object.assign(exporting, { step: 'saved', saved: reply.path })
    } catch (error) {
      Object.assign(exporting, { step: 'choose', error: error.message })
    } finally {
      exporting.busy = false
      this.busy = false
      if (this.root.isConnected) this.show('export')
    }
  }

  async copyExport() {
    const { exporting } = this
    const { yaml } = exporting.choices.find(item => item.kind === exporting.kind)
    try {
      await navigator.clipboard.writeText(yaml)
      exporting.copied = 'done'
    } catch { exporting.copied = 'failed' }
    if (this.mode === 'export' && this.exporting === exporting) drawStudio(this)
  }

  get readOnly() { return this.draft?.id === adoptPrId }

  writable() {
    if (this.readOnly) throw new Error('Adopt PR is a built-in, plan-only workflow and cannot be edited.')
    return writable(this.library, this.draft)
  }

  action(name, value) {
    this.error = null
    if (this.readOnly && ['duplicate', 'extend', 'meta', 'insert', 'add', 'choose-kind', 'continue-done', 'reset', 'reset-option', 'reuse', 'remove', 'flow', 'remove-stage', 'restore-stage', 'save'].includes(name)) return
    switch (name) {
      case 'studio-back':
      case 'cancel-edit': return this.back()
      case 'retry-load': return this.open()
      case 'library': return this.show('library')
      case 'load': {
        if (value === this.draft.id) return this.show('diagram')
        if (this.dirty) return this.confirmDiscard(() => this.load(value))
        return this.load(value)
      }
      case 'discard': return this.discard()
      case 'undo':
      case 'redo': {
        const [from, to] = name === 'undo' ? [this.past, this.future] : [this.future, this.past]
        if (!from.length) return
        to.push(this.draft)
        return this.change(from.pop(), null, false)
      }
      case 'blank': {
        this.selected = null
        this.baseParent = 'default'
        this.editing = { ...duplicate(entry(this.library, 'default').template, true), name: 'My workflow', nodes: [], settings: {} }
        this.show('meta')
        this.root.querySelector('[name=name]')?.select()
        return
      }
      case 'duplicate':
      case 'extend':
      case 'meta': {
        this.selected = null
        this.baseParent = name === 'extend' ? this.draft.id : this.draft.parent
        this.editing = name === 'meta' ? this.writable() : duplicate(this.draft, name === 'extend')
        this.show('meta')
        this.root.querySelector('[name=name]')?.select()
        return
      }
      case 'continue-done': {
        if (this.invalid) return this.errorMessage('Fix the problem shown above before continuing to Done.')
        try {
          const preview = continuationPreview(this.library, this.draft, this.plan)
          if (!preview) return this.errorMessage('This workflow cannot continue to Done.')
          if (!preview.ok) return this.errorMessage(preview.error)
          return this.change(preview.draft, preview.added[0] || 'CI-WATCH')
        } catch (error) {
          return this.errorMessage(error.message)
        }
      }
      case 'export': return void this.openExport()
      case 'export-copy': return void this.copyExport()
      case 'export-save': {
        Object.assign(this.exporting, { step: 'confirm', error: null })
        drawStudio(this)
        const confirm = this.root.querySelector('[data-action="export-confirm"]')
        confirm?.scrollIntoView({ block: 'nearest' })
        return confirm?.focus({ preventScroll: true })
      }
      case 'export-cancel': this.exporting.step = 'choose'; return drawStudio(this)
      case 'export-confirm': return void this.saveExport()
      case 'use': return this.exit(true)
      case 'save': return this.save()
      case 'recover': return this.recover()
      case 'insert':
      case 'add':
        if (this.plan.nodes.length >= this.library.catalog.max_nodes) return this.errorMessage('This workflow has reached its node limit.')
        this.target = value || null
        return this.show('picker')
      case 'choose-kind': return this.add(value)
      case 'inspect-node': return this.inspect(value)
      case 'reset': {
        const next = this.writable()
        delete next.settings[this.selected]
        this.pending = null
        return this.change(next, this.selected)
      }
      case 'reset-option': {
        // Removes one override while keeping sibling unsaved edits; inherited value shows again.
        const form = this.root.querySelector('.wf-editor')
        const current = form ? settingsFrom(new FormData(form), declared(this.library.catalog, this.selected)) :
          { ...(this.pending || this.draft.settings[this.selected]) }
        delete current[value]
        this.pending = current
        return this.show('core', 'reset-option')
      }
      case 'reuse': {
        const source = this.root.querySelector('[name=reuse]')?.value
        if (!source) return
        this.pending = reuseFrom(this, this.selected, source)
        return this.show('core')
      }
      case 'remove': {
        if (this.locked) return
        const next = this.writable()
        next.nodes = next.nodes.filter(n => n.id !== this.selected)
        next.nodes.forEach(n => { n.after = n.after.filter(id => id !== this.selected) })
        return this.change(prune(next, this.selected), this.editing.before)
      }
      case 'flow':
        this.selected = value
        return this.show('flow')
      case 'remove-stage': {
        const next = this.writable()
        next.removed = [...new Set([...(next.removed || []), value])]
        return this.change(prune(next, value), value)
      }
      case 'restore-stage': {
        try {
          return this.change(restoreStage(this.draft, value, this.library), value)
        } catch (error) {
          return this.errorMessage(error.message)
        }
      }
    }
  }

  // One stage's connections, skip and loop, read from the flow form. Inherited elements are never in the form.
  applyFlow(data) {
    const id = this.selected
    const next = this.writable()
    next.edges = [...(next.edges || []).filter(edge => edge.to !== id), ...data.getAll('link').map(from => ({ from, to: id }))]
    next.skips = (next.skips || []).filter(entry => entry.node !== id)
    if (data.get('skip')) next.skips.push({ node: id, reason: (data.get('skip_reason') || '').trim() })
    next.loops = (next.loops || []).filter(entry => entry.trigger !== id)
    if (data.get('loop')) {
      const retries = (data.get('loop_retries') || '').trim()
      next.loops.push({ trigger: id, target: 'BUILD', exit: (data.get('loop_exit') || '').trim(), retries: retries === '' ? null : Number(retries) })
    }
    this.change(tidy(next), id)
  }

  add(kind) {
    const before = defaultPlacement(this.library.catalog, this.plan, kind, this.target)
    if (!before) return
    const [label, , prompt] = kinds[kind]
    const node = { id: 'w-' + uuid(), kind, name: label, before, after: [] }
    if (kind === 'check') node.check = this.library.catalog.checks[0]
    else if (kind === 'tool') Object.assign(node, { tool: this.library.catalog.tools[0].label, inputs: {}, name: this.library.catalog.tools[0].label })
    else node.prompt = prompt
    this.selected = null
    this.locked = false
    this.editing = node
    this.show('node')
    this.root.querySelector('[name=name]')?.select()
  }

  // Keeps the effective values, inline errors and diff in step with what is typed.
  refresh(input) {
    if (this.mode !== 'core' || !input.name?.startsWith('opt:')) return
    this.optionError = null
    annotate(input.form, this, this.selected, settingsFrom(new FormData(input.form), declared(this.library.catalog, this.selected)))
  }

  inspect(id) {
    this.selected = id
    this.pending = null
    this.optionError = null
    const node = this.plan.nodes.find(n => n.id === id)
    if (!node) return this.show('core')
    this.locked = isBuiltin(this.draft) || !this.draft.nodes.some(n => n.id === id)
    this.editing = copy(node)
    this.show('node')
  }

  updateFields(input) {
    if (this.mode === 'export' && input.name === 'destination') {
      Object.assign(this.exporting, { kind: input.value, step: 'choose', copied: null, error: null })
      drawStudio(this)
      this.root.querySelector('[name=destination]:checked')?.focus()
      return
    }
    if (this.mode === 'core' && input.name?.startsWith('opt:')) return this.refresh(input)
    if (!['before', 'scope', 'parent', 'finish', 'tool'].includes(input.name)) return
    const data = new FormData(input.form)
    this.error = null
    if (this.mode === 'meta') {
      const previous = { scope: this.editing.scope, parent: this.editing.parent }
      const lockedParent = this.baseParent && this.baseParent !== 'default' ? this.baseParent : null
      Object.assign(this.editing, Object.fromEntries(data))
      if (this.editing.project_mode) this.editing.finish = 'DONE'
      const { scope, parent, finish } = this.editing
      const targetEntry = entry(this.library, parent)
      if (lockedParent) {
        const lockedEntry = entry(this.library, lockedParent)
        const lockedName = lockedEntry?.template.name || lockedParent
        if (isLossyReparent(this.library, lockedParent, parent)) {
          this.editing.parent = previous.parent
          this.error = 'Cannot change parent away from ' + lockedName + ' because it would drop inherited constraints. Open ' + lockedName + ' instead.'
        } else if (lockedEntry && scopes.indexOf(lockedEntry.template.scope) >= scopes.indexOf(scope)) {
          this.editing.scope = previous.scope
          this.error = 'Scope must stay narrower than parent workflow ' + lockedName + '. Open ' + lockedName + ' instead.'
        }
      } else if (!targetEntry || parent === adoptPrId || (parent !== 'default' && scopes.indexOf(targetEntry.template.scope) >= scopes.indexOf(scope))) {
        this.editing.parent = 'default'
      }
      const limit = entry(this.library, this.editing.parent).plan.finish
      if (!stages(this.library.catalog, limit).includes(finish)) this.editing.finish = limit
    } else {
      const next = this.readNode(data)
      this.editing = input.name === 'tool' ? { ...next, name: next.tool, inputs: {} } : { ...next, after: [] }
    }
    drawStudio(this)
    this.root.querySelector('[name=' + input.name + ']')?.focus()
  }

  readNode(data) {
    const { id, kind } = this.editing
    const base = { id, kind, name: data.get('name').trim(), before: data.get('before'), after: data.getAll('after') }
    if (kind === 'tool') {
      const tool = toolFrom(data, this.library.catalog)
      // A typed link also orders the nodes when both sit before the same step.
      const linked = Object.values(tool.inputs).map(binding => binding.from?.node).filter(Boolean)
        .filter(source => this.plan.nodes.some(n => n.id === source && n.before === base.before))
      return { ...base, after: [...new Set([...base.after, ...linked])], ...tool }
    }
    return kind === 'check' ? { ...base, check: data.get('check') } : { ...base, ...optionsFrom(data) }
  }

  apply(data) {
    if (this.mode === 'meta' ? this.editing?.id === adoptPrId : this.readOnly) return
    if (this.mode === 'meta') {
      const updated = { ...this.editing, ...Object.fromEntries(data), name: data.get('name').trim() }
      if (!updated.name) return this.errorMessage('Enter a workflow name.')
      const lockedParent = this.baseParent && this.baseParent !== 'default' ? this.baseParent : null
      if (lockedParent && isLossyReparent(this.library, lockedParent, updated.parent)) {
        const parentName = entry(this.library, lockedParent)?.template.name || lockedParent
        return this.errorMessage('Cannot change parent away from ' + parentName + ' because it would drop inherited constraints. Open ' + parentName + ' instead.')
      }
      const active = stages(this.library.catalog, updated.finish)
      if (Object.keys(updated.settings).some(id => !active.includes(id))) return this.errorMessage('Reset settings for later steps before changing the stopping point.')
      // Keep removals beyond the ending so extending the workflow does not restore them.
      return this.change(tidy(updated))
    }
    if (this.mode === 'flow') return this.applyFlow(data)
    const next = this.writable()
    if (this.mode === 'core') {
      const options = settingsFrom(data, declared(this.library.catalog, this.selected))
      this.pending = null
      if (Object.keys(options).length) next.settings[this.selected] = options
      else delete next.settings[this.selected]
      return this.change(next, this.selected)
    }
    if (this.locked) return
    const node = this.readNode(data)
    if (!node.name || (!node.prompt && !['check', 'tool'].includes(node.kind))) return this.errorMessage('Enter a node name and instructions.')
    if (!this.selected) next.nodes.push(node)
    else next.nodes = next.nodes.map(n => n.id === node.id ? node : n)
    this.change(next, node.id)
  }

  errorMessage(message) {
    this.error = message
    const form = this.root.querySelector('.wf-editor')
    if (!form) return drawStudio(this)
    let feedback = form.querySelector('[role=alert]')
    if (!feedback) {
      feedback = document.createElement('div')
      feedback.className = 'notice failed'
      feedback.setAttribute('role', 'alert')
      form.querySelector('.wf-buttons').before(feedback)
    }
    feedback.textContent = message
    feedback.scrollIntoView({ block: 'nearest' })
  }

  async save() {
    if (this.invalid || this.readOnly) return
    this.busy = true
    drawStudio(this)
    try {
      if (this.preview) this.library = saveSample(this.library, this.draft)
      else {
        const template = this.draft
        await this.request('validate_workflow', { template })
        this.library = await this.request('save_workflow', { template, revision: this.library.revision })
      }
      this.load(this.draft.id)
      this.saved = true
    } catch (error) {
      this.error = error.message
      this.conflict = error.code === 'workflow_conflict'
      // Show a rejected override beside the option that caused it.
      const option = locate(this.library.catalog, error.message)
      if (option && this.root.isConnected) {
        this.optionError = { ...option, message: error.message }
        this.error = null
        this.selected = option.node
        this.pending = null
        this.mode = 'core'
      }
    } finally {
      this.busy = false
      if (this.root.isConnected) drawStudio(this)
    }
  }

  async recover() {
    this.busy = true
    drawStudio(this)
    try {
      const fresh = await this.request('workflows')
      const recovery = duplicate(this.draft)
      layout(fresh, recovery)
      this.library = fresh
      this.load(this.id)
      this.change(recovery)
    } catch (error) { this.error = error.message }
    finally { this.busy = false; drawStudio(this) }
  }
}
