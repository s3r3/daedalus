import type { DeckIssue } from './deck.ts';

// Kept local so this module stays pure/browser-safe (no node:* transitively).
const LONG_TEXT_CHARS = 140;

export type PropSchemaType = 'string' | 'number' | 'boolean' | 'array' | 'object';

export type PropSchema = {
  type: PropSchemaType;
  items?: PropSchema;
  properties?: Record<string, PropSchema>;
  required?: string[];
  maxItems?: number;
  minItems?: number;
  maxLength?: number;
  enum?: Array<string | number | boolean>;
};

export type LayoutSchema = {
  type: 'object';
  required: string[];
  properties: Record<string, PropSchema>;
  additionalProperties: false;
};

export type LayoutCategory = 'opener' | 'content' | 'visual' | 'data' | 'closing';

export type LayoutDef = {
  id: string;
  label: string;
  category: LayoutCategory;
  schema: LayoutSchema;
  defaults: Record<string, unknown>;
};

const s = (): PropSchema => ({ type: 'string' });
const n = (): PropSchema => ({ type: 'number' });
// A few fields are number|string in the spec (section.number, stats.value);
// the lite schema types them as string and the validator also accepts numbers.
type LoosePropSchema = PropSchema & { allowNumber?: boolean };

function stringArray(minItems?: number, maxItems?: number): PropSchema {
  return { type: 'array', items: s(), ...(minItems !== undefined ? { minItems } : {}), ...(maxItems !== undefined ? { maxItems } : {}) };
}

function obj(required: string[], properties: Record<string, PropSchema>): PropSchema {
  return { type: 'object', required, properties };
}

function schema(required: string[], properties: Record<string, PropSchema>): LayoutSchema {
  return { type: 'object', required, properties, additionalProperties: false };
}

const columnSchema = (): PropSchema => obj(['heading', 'points'], { heading: s(), points: stringArray(1, 7) });
const namedColumnSchema = (): PropSchema => obj(['title', 'points'], { title: s(), points: stringArray(1, 7) });

export const LAYOUTS: LayoutDef[] = [
  {
    id: 'title', label: 'Title', category: 'opener',
    schema: schema(['title'], { title: s(), subtitle: s() }),
    defaults: { title: 'Untitled presentation', subtitle: '' },
  },
  {
    id: 'section', label: 'Section divider', category: 'opener',
    // number may be number|string; schema encodes as string, validator accepts numbers for this field via allowNumber on the property below.
    schema: schema(['title'], { title: s(), number: { type: 'string' } as PropSchema }),
    defaults: { title: 'Section', number: 1 },
  },
  {
    id: 'bullets', label: 'Bullets', category: 'content',
    schema: schema(['title', 'points'], { title: s(), points: stringArray(1, 7) }),
    defaults: { title: 'Key points', points: ['First point'] },
  },
  {
    id: 'numbered-steps', label: 'Numbered steps', category: 'content',
    schema: schema(['title', 'steps'], {
      title: s(),
      steps: { type: 'array', minItems: 2, maxItems: 6, items: obj(['title'], { title: s(), desc: s() }) },
    }),
    defaults: {
      title: 'Work steps',
      steps: [
        { title: 'Prepare the context', desc: 'Gather material and problem constraints' },
        { title: 'Build the plan', desc: 'Break the goal into measurable steps' },
        { title: 'Execute in stages', desc: 'Work one step at a time' },
        { title: 'Validate the result', desc: 'Check the output against the done criteria' },
      ],
    },
  },
  {
    id: 'two-column', label: 'Two column', category: 'content',
    schema: schema(['title', 'left', 'right'], { title: s(), left: columnSchema(), right: columnSchema() }),
    defaults: { title: 'Two columns', left: { heading: 'Left', points: ['Point'] }, right: { heading: 'Right', points: ['Point'] } },
  },
  {
    id: 'code-focus', label: 'Code focus', category: 'content',
    schema: schema(['title', 'code'], { title: s(), code: s(), language: s(), points: stringArray(0, 5) }),
    defaults: {
      title: 'Implementation core',
      language: 'ts',
      code: 'function greet(name: string): string {\n  return `Hello, ${name}!`;\n}',
      points: ['A pure function with no side effects', 'Easy to test in isolation'],
    },
  },
  {
    id: 'image-side', label: 'Image side', category: 'visual',
    schema: schema(['title', 'points', 'image'], { title: s(), points: stringArray(1, 7), image: s(), alt: s(), side: { type: 'string', enum: ['left', 'right'] } }),
    defaults: { title: 'Visual', points: ['Point'], image: 'image.png', side: 'right' },
  },
  {
    id: 'diagram-flow', label: 'Flow diagram', category: 'visual',
    schema: schema(['title', 'steps'], {
      title: s(),
      steps: { type: 'array', minItems: 3, maxItems: 6, items: obj(['title'], { title: s(), desc: s() }) },
    }),
    defaults: { title: 'Process', steps: [{ title: 'Start' }, { title: 'Work' }, { title: 'Done' }] },
  },
  {
    id: 'diagram-cycle', label: 'Cycle diagram', category: 'visual',
    schema: schema(['title', 'nodes'], { title: s(), nodes: { type: 'array', items: s(), minItems: 4, maxItems: 4 } }),
    defaults: { title: 'Cycle', nodes: ['Plan', 'Do', 'Check', 'Act'] },
  },
  {
    id: 'diagram-hierarchy', label: 'Hierarchy diagram', category: 'visual',
    schema: schema(['title', 'root', 'groups'], {
      title: s(), root: s(),
      groups: { type: 'array', minItems: 1, maxItems: 4, items: obj(['label', 'items'], { label: s(), items: stringArray(1, 8) }) },
    }),
    defaults: { title: 'Structure', root: 'Root', groups: [{ label: 'Group', items: ['Item'] }] },
  },
  {
    id: 'chevron-process', label: 'Chevron process', category: 'visual',
    schema: schema(['title', 'steps'], {
      title: s(),
      steps: { type: 'array', minItems: 3, maxItems: 6, items: obj(['title'], { title: s(), desc: s() }) },
    }),
    defaults: {
      title: 'Approval flow',
      steps: [{ title: 'Submission', desc: 'The proposal comes in from the requester' }, { title: 'Review', desc: 'The team checks feasibility' }, { title: 'Revision', desc: 'Fixes follow the review notes' }, { title: 'Approval', desc: 'The official decision is issued' }],
    },
  },
  {
    id: 'diagram-pyramid', label: 'Pyramid diagram', category: 'visual',
    schema: schema(['title', 'tiers'], {
      title: s(),
      tiers: { type: 'array', minItems: 3, maxItems: 4, items: obj(['label'], { label: s(), desc: s() }) },
    }),
    defaults: {
      title: 'Levels of need',
      tiers: [
        { label: 'Vision', desc: 'Why the system exists' },
        { label: 'Strategy', desc: 'Direction and priority choices' },
        { label: 'Tactics', desc: 'The annual work program' },
        { label: 'Operations', desc: 'Measured daily execution' },
      ],
    },
  },
  {
    id: 'timeline', label: 'Timeline', category: 'visual',
    schema: schema(['title', 'events'], {
      title: s(),
      events: { type: 'array', minItems: 2, maxItems: 6, items: obj(['when', 'title'], { when: s(), title: s(), desc: s() }) },
    }),
    defaults: { title: 'Timeline', events: [{ when: '2024', title: 'Start' }, { when: '2025', title: 'Launch' }] },
  },
  {
    id: 'roadmap', label: 'Roadmap', category: 'visual',
    schema: schema(['title', 'phases'], {
      title: s(),
      phases: { type: 'array', minItems: 3, maxItems: 4, items: obj(['label'], { label: s(), items: stringArray(1, 5) }) },
    }),
    defaults: {
      title: 'Product roadmap',
      phases: [
        { label: 'Phase 1 — Foundation', items: ['User research', 'Initial prototype'] },
        { label: 'Phase 2 — Build', items: ['Core features', 'Internal testing'] },
        { label: 'Phase 3 — Release', items: ['Public beta', 'Documentation'] },
        { label: 'Phase 4 — Grow', items: ['Feature iteration', 'Infrastructure scale'] },
      ],
    },
  },
  {
    id: 'comparison', label: 'Comparison', category: 'visual',
    schema: schema(['title', 'left', 'right'], { title: s(), left: namedColumnSchema(), right: namedColumnSchema(), verdict: s() }),
    defaults: { title: 'Comparison', left: { title: 'Option A', points: ['Pro'] }, right: { title: 'Option B', points: ['Pro'] } },
  },
  {
    id: 'versus', label: 'Versus', category: 'visual',
    schema: schema(['title', 'left', 'right'], { title: s(), left: namedColumnSchema(), right: namedColumnSchema(), verdict: s() }),
    defaults: {
      title: 'Head to head',
      left: { title: 'Option A', points: ['Wins on speed'] },
      right: { title: 'Option B', points: ['Wins on cost'] },
      verdict: '',
    },
  },
  {
    id: 'matrix-quadrant', label: 'Quadrant matrix', category: 'visual',
    schema: schema(['title', 'xAxis', 'yAxis', 'quadrants'], {
      title: s(), xAxis: s(), yAxis: s(),
      quadrants: { type: 'array', minItems: 4, maxItems: 4, items: obj(['label'], { label: s(), items: stringArray(1, 4) }) },
    }),
    defaults: {
      title: 'Priority matrix',
      xAxis: 'Impact →',
      yAxis: 'Effort →',
      quadrants: [
        { label: 'Do first', items: ['Critical fixes'] },
        { label: 'Schedule', items: ['Planned big features'] },
        { label: 'Delegate', items: ['Recurring routine tasks'] },
        { label: 'Eliminate', items: ['Unused experiments'] },
      ],
    },
  },
  {
    id: 'chart-bar', label: 'Bar chart', category: 'data',
    schema: schema(['title', 'data'], {
      title: s(),
      data: { type: 'array', minItems: 2, maxItems: 8, items: obj(['label', 'value'], { label: s(), value: n() }) },
      unit: s(),
    }),
    defaults: { title: 'Bar chart', data: [{ label: 'A', value: 10 }, { label: 'B', value: 20 }] },
  },
  {
    id: 'chart-line', label: 'Line chart', category: 'data',
    schema: schema(['title', 'series'], {
      title: s(),
      series: { type: 'array', minItems: 1, maxItems: 3, items: obj(['name', 'points'], { name: s(), points: { type: 'array', items: n(), minItems: 2 } }) },
      unit: s(),
    }),
    defaults: { title: 'Trend', series: [{ name: 'Series 1', points: [1, 2, 3] }] },
  },
  {
    id: 'chart-donut', label: 'Donut chart', category: 'data',
    schema: schema(['title', 'slices'], {
      title: s(),
      slices: { type: 'array', minItems: 2, maxItems: 6, items: obj(['label', 'value'], { label: s(), value: n() }) },
      unit: s(),
    }),
    defaults: { title: 'Share', slices: [{ label: 'A', value: 60 }, { label: 'B', value: 40 }] },
  },
  {
    id: 'table', label: 'Table', category: 'data',
    schema: schema(['title', 'columns', 'rows'], {
      title: s(),
      columns: { type: 'array', items: s(), minItems: 2, maxItems: 6 },
      rows: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'array', items: s() } },
    }),
    defaults: { title: 'Table', columns: ['Column 1', 'Column 2'], rows: [['A', 'B']] },
  },
  {
    id: 'stats', label: 'Stats', category: 'data',
    schema: schema(['title', 'stats'], {
      title: s(),
      stats: { type: 'array', minItems: 2, maxItems: 4, items: obj(['value', 'label'], { value: s(), label: s() }) },
    }),
    defaults: { title: 'Highlights', stats: [{ value: '100%', label: 'Coverage' }, { value: '2x', label: 'Faster' }] },
  },
  {
    id: 'big-stat', label: 'Big number', category: 'data',
    schema: schema(['value', 'label'], { title: s(), value: s(), label: s(), points: stringArray(0, 3) }),
    defaults: {
      title: 'Headline result',
      value: '92%',
      label: 'Tasks finished without a retry',
      points: ['Up from 71% last quarter', 'Measured on the last 1,250 tasks'],
    },
  },
  {
    id: 'quote', label: 'Quote', category: 'content',
    schema: schema(['text'], { text: s(), author: s() }),
    defaults: { text: 'A memorable quote.', author: '' },
  },
  {
    id: 'testimonial', label: 'Testimonial', category: 'content',
    schema: schema(['text', 'name'], {
      text: s(), name: s(), role: s(),
      metrics: { type: 'array', minItems: 0, maxItems: 3, items: obj(['value', 'label'], { value: s(), label: s() }) },
    }),
    defaults: {
      text: 'Since adopting this flow, work that used to take all day finishes before lunch.',
      name: 'Pilot user',
      role: 'Team lead',
      metrics: [{ value: '3x', label: 'Faster' }],
    },
  },
  {
    id: 'icon-grid', label: 'Icon grid', category: 'visual',
    schema: schema(['title', 'items'], {
      title: s(),
      items: { type: 'array', minItems: 3, maxItems: 6, items: obj(['icon', 'title'], { icon: s(), title: s(), desc: s() }) },
    }),
    defaults: { title: 'Features', items: [{ icon: 'zap', title: 'Fast' }, { icon: 'shield', title: 'Safe' }, { icon: 'heart', title: 'Loved' }] },
  },
  {
    id: 'profile-cards', label: 'Profile cards', category: 'content',
    schema: schema(['title', 'people'], {
      title: s(),
      people: { type: 'array', minItems: 3, maxItems: 4, items: obj(['name', 'role'], { name: s(), role: s(), note: s() }) },
    }),
    defaults: {
      title: 'Core team',
      people: [
        { name: 'Andini Prameswari', role: 'Team Lead', note: 'Owns direction and final decisions' },
        { name: 'Bagas Nugraha', role: 'Core Engineer', note: 'Owns the agent execution engine' },
        { name: 'Citra Lestari', role: 'Systems Designer', note: 'Designs surfaces and flows' },
      ],
    },
  },
  {
    id: 'glossary', label: 'Glossary', category: 'content',
    schema: schema(['title', 'terms'], {
      title: s(),
      terms: { type: 'array', minItems: 4, maxItems: 6, items: obj(['term', 'definition'], { term: s(), definition: s() }) },
    }),
    defaults: {
      title: 'Glossary',
      terms: [
        { term: 'Agent', definition: 'A system that runs work steps toward a goal' },
        { term: 'Prompt', definition: 'Natural-language instructions from the user' },
        { term: 'Workspace', definition: 'The working folder that forms the shared context' },
        { term: 'Artifact', definition: 'The final result, produced and validated' },
      ],
    },
  },
  {
    id: 'mosaic', label: 'Mosaic', category: 'visual',
    schema: schema(['tiles'], {
      title: s(), caption: s(),
      tiles: { type: 'array', minItems: 4, maxItems: 4, items: obj(['image'], { image: s(), alt: s(), caption: s() }) },
    }),
    defaults: {
      title: 'Gallery',
      caption: '',
      tiles: [
        { image: 'gallery-main.png', alt: 'Main view' },
        { image: 'gallery-detail.png', alt: 'Surface detail' },
        { image: 'gallery-process.png', alt: 'Process running' },
        { image: 'gallery-result.png', alt: 'Final result' },
      ],
    },
  },
  {
    id: 'agenda-toc', label: 'Agenda', category: 'opener',
    schema: schema(['title', 'items'], {
      title: s(),
      items: { type: 'array', minItems: 3, maxItems: 7, items: obj(['label'], { label: s(), page: s() }) },
    }),
    defaults: {
      title: 'Session Agenda: Reading This Deck in Six Chapters',
      items: [
        { label: 'Context and Problem Urgency', page: '02' },
        { label: 'Field Evidence and Key Findings', page: '05' },
        { label: 'Proposed Design and Workflow', page: '09' },
        { label: 'Technical Feasibility and Cost', page: '13' },
        { label: 'Test Plan and Success Criteria', page: '17' },
        { label: 'The Decision Asked For Today', page: '21' },
      ],
    },
  },
  {
    id: 'kpi-band', label: 'KPI band', category: 'data',
    schema: schema(['kpis'], {
      title: s(),
      kpis: { type: 'array', minItems: 3, maxItems: 4, items: obj(['value', 'label'], { value: s(), label: s(), delta: s(), deltaUp: { type: 'boolean' } }) },
    }),
    defaults: {
      title: 'This Quarter in Four Numbers',
      kpis: [
        { value: '92,4%', label: 'Tasks finished without re-escalation', delta: '+6.1 pt', deltaUp: true },
        { value: '31 min', label: 'Median prompt-to-result time', delta: '-8 min', deltaUp: true },
        { value: '4.7/5', label: 'Presenter satisfaction with the final result', delta: '+0.3', deltaUp: true },
        { value: '2.1%', label: 'Slides rejected by the density validator', delta: '+0.4 pt', deltaUp: false },
      ],
    },
  },
  {
    id: 'funnel', label: 'Funnel', category: 'visual',
    schema: schema(['title', 'stages'], {
      title: s(),
      stages: { type: 'array', minItems: 3, maxItems: 4, items: obj(['label'], { label: s(), value: n(), desc: s() }) },
    }),
    defaults: {
      title: 'From a Rough Prompt to a Presentation-Ready Deck',
      stages: [
        { label: 'Prompt in', value: 100, desc: 'Every request is accepted as-is' },
        { label: 'Structured outline', value: 78, desc: 'The topic is split into numbered slides' },
        { label: 'Content validated', value: 54, desc: 'Density and schema pass the checker' },
        { label: 'PPTX delivered', value: 41, desc: 'The presenter downloads the final file' },
      ],
    },
  },
  {
    id: 'gantt-bars', label: 'Gantt bars', category: 'visual',
    schema: schema(['title', 'bars'], {
      title: s(), startLabel: s(), endLabel: s(),
      bars: { type: 'array', minItems: 3, maxItems: 6, items: obj(['label'], { label: s(), start: n(), span: n(), note: s() }) },
    }),
    defaults: {
      title: 'One-Semester Schedule: Five Lines in Sequence',
      startLabel: 'Week 1',
      endLabel: 'Week 16',
      bars: [
        { label: 'Research & outline', start: 0, span: 25, note: 'chapters 1–2' },
        { label: 'Core implementation', start: 15, span: 38, note: 'slide engine' },
        { label: 'Layout library', start: 40, span: 30, note: '50 layouts' },
        { label: 'User testing', start: 62, span: 22, note: '5 respondents' },
        { label: 'Report writing', start: 74, span: 26, note: 'chapters 3–5' },
      ],
    },
  },
  {
    id: 'org-chart', label: 'Org chart', category: 'visual',
    schema: schema(['title', 'root', 'reports'], {
      title: s(),
      root: obj(['name', 'role'], { name: s(), role: s() }),
      reports: { type: 'array', minItems: 2, maxItems: 4, items: obj(['name', 'role'], { name: s(), role: s(), members: stringArray(0, 4) }) },
    }),
    defaults: {
      title: 'The Team Structure Behind This Deck',
      root: { name: 'Andini Prameswari', role: 'Project lead & quality owner' },
      reports: [
        { name: 'Bagas Nugraha', role: 'Engine & pipeline', members: ['Raka', 'Sinta'] },
        { name: 'Citra Lestari', role: 'Design & layout', members: ['Dewi', 'Eko', 'Fajar'] },
        { name: 'Fajar Ramadhan', role: 'Testing & validation', members: ['Gita'] },
      ],
    },
  },
  {
    id: 'pros-cons', label: 'Pros & cons', category: 'visual',
    schema: schema(['title', 'pros', 'cons'], { title: s(), pros: namedColumnSchema(), cons: namedColumnSchema() }),
    defaults: {
      title: 'Weighing It: A Slide Engine Separate from the Coding Loop',
      pros: {
        title: 'Measured benefits',
        points: [
          'Isolated failures: slide errors do not break the coding session',
          'The density validator enforces tidiness from the outline on',
          'Deterministic PPTX export, easy to regression-test',
        ],
      },
      cons: {
        title: 'The costs to pay',
        points: [
          'Two engines to maintain: the agent loop and the slide engine',
          'Cross-domain features must be written twice',
          'Contributor onboarding is longer at first',
        ],
      },
    },
  },
  {
    id: 'pricing-tiers', label: 'Pricing tiers', category: 'data',
    schema: schema(['title', 'tiers'], {
      title: s(), note: s(),
      tiers: {
        type: 'array', minItems: 3, maxItems: 3,
        items: obj(['name', 'price'], { name: s(), price: s(), period: s(), features: stringArray(2, 6), featured: { type: 'boolean' } }),
      },
    }),
    defaults: {
      title: 'Three Deck-Building Service Packages for Teams',
      note: 'Every package includes PPTX export and one layout revision round.',
      tiers: [
        { name: 'Dasar', price: 'Rp0', period: 'for a trial', features: ['12 core layouts', '1 built-in theme', 'Standard PPTX export'] },
        { name: 'Tim', price: 'Rp149rb', period: 'per user / month', featured: true, features: ['50 full layouts', '5 built-in themes', 'Placeholder image upload', 'Density validator'] },
        { name: 'Institusi', price: 'Contact us', period: 'annual license', features: ['All Team features', 'Custom campus theme', 'Priority support'] },
      ],
    },
  },
  {
    id: 'faq', label: 'FAQ', category: 'content',
    schema: schema(['title', 'items'], {
      title: s(),
      items: { type: 'array', minItems: 3, maxItems: 5, items: obj(['q', 'a'], { q: s(), a: s() }) },
    }),
    defaults: {
      title: 'Questions Examiners Ask Most Often',
      items: [
        { q: 'Why are slides separate from the coding agent?', a: 'So format failures stay isolated and every slide output passes the same validator.' },
        { q: 'What happens when the model gives too much content?', a: 'The validator rejects the slide before it shows; the engine asks for a bounded fix, not a guess.' },
        { q: 'Can the presenter replace a placeholder image?', a: 'Yes. Click the placeholder in Edit mode, upload a file, and the real image is exported into the PPTX.' },
        { q: 'Which themes are available?', a: 'Five built-in themes: General, Midnight Scholar, Documentary, Mono Luxe, and Ocean.' },
      ],
    },
  },
  {
    id: 'steps-cards', label: 'Steps cards', category: 'visual',
    schema: schema(['title', 'steps'], {
      title: s(),
      steps: { type: 'array', minItems: 3, maxItems: 4, items: obj(['title'], { icon: s(), title: s(), desc: s() }) },
    }),
    defaults: {
      title: 'Four Steps from Prompt to PPTX',
      steps: [
        { icon: 'pen-line', title: 'Write the prompt', desc: 'Topic, slide count, and language are chosen explicitly' },
        { icon: 'list-tree', title: 'Review the outline', desc: 'The outline shows in the panel before generation' },
        { icon: 'layout-grid', title: 'Pick a theme', desc: 'One of five built-in design directions' },
        { icon: 'download', title: 'Download the PPTX', desc: 'The validated result is ready to present' },
      ],
    },
  },
  {
    id: 'split-visual-quote', label: 'Visual quote', category: 'visual',
    schema: schema(['quote'], {
      quote: s(), author: s(), role: s(), image: s(), alt: s(),
      side: { type: 'string', enum: ['left', 'right'] },
    }),
    defaults: {
      quote: 'A tidy deck is not about decoration — it makes the argument checkable before it is presented.',
      author: 'Dr. Ratna Wulandari',
      role: 'Thesis supervisor, Example University',
      alt: 'Photo of a supervision session in the seminar room',
    },
  },
  {
    id: 'banner-cta', label: 'CTA banner', category: 'closing',
    schema: schema(['title', 'primary'], { title: s(), subtitle: s(), primary: s(), secondary: s(), note: s() }),
    defaults: {
      title: 'Ready to Build Your First Deck?',
      subtitle: 'Write one prompt, review its outline, and download the PPTX in under five minutes.',
      primary: 'Start Building a Deck',
      secondary: 'See a Sample Result',
      note: 'No credit card. Files are stored locally in your workspace.',
    },
  },
  {
    id: 'logo-wall', label: 'Logo wall', category: 'visual',
    schema: schema(['logos'], {
      title: s(),
      logos: { type: 'array', minItems: 6, maxItems: 8, items: obj(['name'], { name: s() }) },
    }),
    defaults: {
      title: 'Trusted by Small Teams on Many Campuses',
      logos: [
        { name: 'Intelligent Systems Lab' }, { name: 'Informatics Association' }, { name: 'Film Club' },
        { name: 'Language Clinic' }, { name: 'Career Center' }, { name: 'Digital Library' },
        { name: 'Data Community' }, { name: 'Design Studio' },
      ],
    },
  },
  {
    id: 'year-markers', label: 'Year markers', category: 'visual',
    schema: schema(['years'], {
      title: s(),
      years: { type: 'array', minItems: 3, maxItems: 5, items: obj(['year', 'label'], { year: s(), label: s(), desc: s() }) },
    }),
    defaults: {
      title: 'Three Years Building the Presentation Engine',
      years: [
        { year: '2024', label: 'Agent foundation', desc: 'The first coding loop and tool registry' },
        { year: '2025', label: 'Web canvas', desc: 'Drag-and-drop slide editor in the browser' },
        { year: '2026', label: 'Library of 50', desc: 'Fifty layouts and five built-in themes' },
      ],
    },
  },
  {
    id: 'stat-duel', label: 'Stat duel', category: 'data',
    schema: schema(['left', 'right', 'delta'], {
      title: s(), note: s(), delta: s(),
      left: obj(['value', 'label'], { value: s(), label: s() }),
      right: obj(['value', 'label'], { value: s(), label: s() }),
    }),
    defaults: {
      title: 'Before and After the Density Validator',
      left: { value: '38%', label: 'Tidy slides on the first attempt (before)' },
      right: { value: '94%', label: 'Tidy slides on the first attempt (after)' },
      delta: '+56 pt',
      note: 'Measured on 214 test decks with dense content, validator active from the outline.',
    },
  },
  {
    id: 'waterfall-steps', label: 'Waterfall steps', category: 'visual',
    schema: schema(['title', 'steps'], {
      title: s(),
      steps: { type: 'array', minItems: 3, maxItems: 4, items: obj(['label'], { label: s(), desc: s() }) },
    }),
    defaults: {
      title: 'Decisions Narrow at Every Review Stage',
      steps: [
        { label: 'Topic accepted', desc: 'All proposals come in unscreened' },
        { label: 'Outline approved', desc: 'The outline is fitted to the audience' },
        { label: 'Content validated', desc: 'Dense slides are rejected before showing' },
        { label: 'Final deck', desc: 'One version ready to defend' },
      ],
    },
  },
  {
    id: 'feature-highlight', label: 'Feature highlight', category: 'content',
    schema: schema(['title', 'checks'], { title: s(), icon: s(), lead: s(), checks: stringArray(3, 6) }),
    defaults: {
      title: 'Density Validator: The Automatic Tidiness Guard',
      icon: 'shield-check',
      lead: 'Every slide is checked before it shows — point count, text length, and image assets are verified against its layout schema.',
      checks: [
        'Rejects excess points before they break the layout',
        'Long-text warnings do not block export',
        'Missing image assets become honest errors',
        'Editor drag-and-drop positions are validated too',
      ],
    },
  },
  {
    id: 'callout', label: 'Callout', category: 'content',
    schema: schema(['title', 'body'], {
      title: s(), body: s(), icon: s(),
      tone: { type: 'string', enum: ['info', 'success', 'warning'] },
      points: stringArray(0, 4),
    }),
    defaults: {
      title: 'Note: Export Requires Assets That Actually Exist',
      body: 'An image slide whose asset is missing fails validation instead of silently showing empty. Upload an image through the editor placeholder, or remove the image field.',
      icon: 'triangle-alert',
      tone: 'warning',
      points: ['Supported formats: PNG, JPG, GIF, WebP', '10 MB file limit per image'],
    },
  },
  {
    id: 'ranking-list', label: 'Ranking list', category: 'data',
    schema: schema(['title', 'entries'], {
      title: s(),
      entries: { type: 'array', minItems: 3, maxItems: 5, items: obj(['label', 'value'], { label: s(), value: n(), note: s() }) },
    }),
    defaults: {
      title: 'Layouts Test Presenters Pick Most Often',
      entries: [
        { label: 'Title opener', value: 96, note: 'almost always used' },
        { label: 'Sequenced points', value: 88, note: 'the main body of the argument' },
        { label: 'Flow diagram', value: 74, note: 'process and cause-effect' },
        { label: 'Bar chart', value: 63, note: 'quantitative evidence' },
        { label: 'Single quote', value: 41, note: 'narrative emphasis' },
      ],
    },
  },
  {
    id: 'hero-image-caption', label: 'Hero image', category: 'visual',
    schema: schema(['image', 'title'], { image: s(), alt: s(), title: s(), caption: s() }),
    defaults: {
      image: 'hero-workshop.png',
      alt: 'Deck-building workshop atmosphere',
      title: 'First Workshop: Twenty Presenters, One Prompt',
      caption: 'Every participant took home a PPTX that passed validation on the first attempt.',
    },
  },
  {
    id: 'quote-wall', label: 'Quote wall', category: 'content',
    schema: schema(['quotes'], {
      title: s(),
      quotes: { type: 'array', minItems: 3, maxItems: 3, items: obj(['text', 'name'], { text: s(), name: s(), role: s() }) },
    }),
    defaults: {
      title: 'What They Said After Trying It',
      quotes: [
        { text: 'An outline I can review first makes me brave enough to give a more specific prompt.', name: 'Sari Melati', role: 'Lecturer assistant' },
        { text: 'The validator rejected my overfull slide — and the result really is much tidier.', name: 'Raka Pradana', role: 'Final-year student' },
        { text: 'Click the placeholder, upload a photo, done. The image lands in the PPTX file.', name: 'Gita Savitri', role: 'Library staff' },
      ],
    },
  },
  {
    id: 'closing', label: 'Closing', category: 'closing',
    schema: schema(['title'], { title: s(), cta: s() }),
    defaults: { title: 'Thank you', cta: '' },
  },
];

/**
 * Pseudo-layout for slides poured into an imported PPT template page
 * (slides/pptx-pages.ts). It is deliberately NOT part of the LAYOUTS
 * catalog: the design lives in the template, never in this list, and
 * generation never offers it — template slides are created only by the
 * template pipeline with slide.templateRef set. `getLayout` resolves it
 * so validators/renderers can name the slide ('Halaman template'), and
 * validateDeck checks its slot map against the actual template page
 * rather than this minimal schema.
 */
export const TEMPLATE_PAGE_LAYOUT: LayoutDef = {
  id: 'template-page', label: 'Template page', category: 'content',
  schema: schema([], { title: s(), slots: { type: 'object' } }),
  defaults: { slots: {} },
};

// Allow section.number to be number|string despite the lite schema typing.
(LAYOUTS.find((l) => l.id === 'section')!.schema.properties.number as LoosePropSchema).allowNumber = true;
// stats.value may be number|string in practice; keep schema string but allow numbers similarly.
(LAYOUTS.find((l) => l.id === 'stats')!.schema.properties.stats!.items!.properties!.value as LoosePropSchema).allowNumber = true;

export const LAYOUT_IDS: string[] = LAYOUTS.map((l) => l.id);

function indexedKeys(field: unknown, prefix: string, cap?: number): string[] {
  const count = Array.isArray(field) ? field.length : 0;
  const n = cap !== undefined ? Math.min(count, cap) : count;
  return Array.from({ length: n }, (_, i) => `${prefix}-${i}`);
}

/**
 * The named, individually placeable blocks a slide of this layout has,
 * given its content (slides/deck.ts `positions` keys). The Web canvas
 * editor drags exactly these blocks, the PPTX exporter places exactly
 * these blocks, and validateDeck rejects placements for anything else —
 * one vocabulary shared by all three. Repeated elements are indexed
 * (`step-0`, `item-2`, `stat-1`, ...) in content order.
 */
export function layoutBlockKeys(layoutId: string, content: Record<string, unknown>): string[] {
  switch (layoutId) {
    case 'title': return ['title', 'subtitle'];
    case 'section': return ['number', 'title'];
    case 'closing': return ['title', 'cta'];
    case 'quote': return ['text', 'author'];
    case 'bullets': return ['title', 'points'];
    case 'numbered-steps': return ['title', ...indexedKeys(content.steps, 'step')];
    case 'two-column': return ['title', 'left', 'right'];
    case 'code-focus': return ['title', 'code', 'points'];
    case 'comparison': return ['title', 'left', 'right', 'verdict'];
    case 'versus': return ['title', 'left', 'right', 'badge', 'verdict'];
    case 'chevron-process': return ['title', ...indexedKeys(content.steps, 'step')];
    case 'diagram-pyramid': return ['title', ...indexedKeys(content.tiers, 'tier')];
    case 'roadmap': return ['title', ...indexedKeys(content.phases, 'phase')];
    case 'matrix-quadrant': return ['title', ...indexedKeys(content.quadrants, 'quadrant', 4)];
    case 'big-stat': return ['title', 'value', 'label', 'points'];
    case 'testimonial': return ['text', 'person', 'metrics'];
    case 'profile-cards': return ['title', ...indexedKeys(content.people, 'person')];
    case 'glossary': return ['title', ...indexedKeys(content.terms, 'term')];
    case 'mosaic': return ['title', ...indexedKeys(content.tiles, 'tile', 4), 'caption'];
    case 'image-side': return ['title', 'points', 'image'];
    case 'diagram-flow': return ['title', ...indexedKeys(content.steps, 'step')];
    case 'diagram-cycle': return ['title', ...indexedKeys(content.nodes, 'node', 4)];
    case 'diagram-hierarchy': return ['title', 'root', ...indexedKeys(content.groups, 'group')];
    case 'timeline': return ['title', ...indexedKeys(content.events, 'event')];
    case 'chart-bar': return ['title', 'chart'];
    case 'chart-line': return ['title', 'chart', 'legend'];
    case 'chart-donut': return ['title', 'chart', 'legend'];
    case 'table': return ['title', 'table'];
    case 'stats': return ['title', ...indexedKeys(content.stats, 'stat')];
    case 'icon-grid': return ['title', ...indexedKeys(content.items, 'item')];
    case 'agenda-toc': return ['title', ...indexedKeys(content.items, 'item')];
    case 'kpi-band': return ['title', ...indexedKeys(content.kpis, 'kpi')];
    case 'funnel': return ['title', ...indexedKeys(content.stages, 'stage')];
    case 'gantt-bars': return ['title', ...indexedKeys(content.bars, 'bar')];
    case 'org-chart': return ['title', 'root', ...indexedKeys(content.reports, 'person')];
    case 'pros-cons': return ['title', 'pros', 'cons'];
    case 'pricing-tiers': return ['title', ...indexedKeys(content.tiers, 'tier'), 'note'];
    case 'faq': return ['title', ...indexedKeys(content.items, 'item')];
    case 'steps-cards': return ['title', ...indexedKeys(content.steps, 'step')];
    case 'split-visual-quote': return ['quote', 'author', 'image'];
    case 'banner-cta': return ['title', 'subtitle', 'actions', 'note'];
    case 'logo-wall': return ['title', ...indexedKeys(content.logos, 'logo')];
    case 'year-markers': return ['title', ...indexedKeys(content.years, 'year')];
    case 'stat-duel': return ['title', 'left', 'delta', 'right', 'note'];
    case 'waterfall-steps': return ['title', ...indexedKeys(content.steps, 'step')];
    case 'feature-highlight': return ['title', 'icon', 'checks'];
    case 'callout': return ['title', 'body', 'points'];
    case 'ranking-list': return ['title', ...indexedKeys(content.entries, 'entry')];
    case 'hero-image-caption': return ['image', 'title', 'caption'];
    case 'quote-wall': return ['title', ...indexedKeys(content.quotes, 'quote')];
    default: return [];
  }
}

export function getLayout(id: string): LayoutDef | undefined {
  if (id === TEMPLATE_PAGE_LAYOUT.id) return TEMPLATE_PAGE_LAYOUT;
  return LAYOUTS.find((l) => l.id === id);
}

/** Compact schema rendering (`*` = required), rendered from the same schema objects the validator enforces, so a model sees the exact field shapes (nested objects and array item fields included) instead of guessing them. Shared by the deck-tool descriptions and the slide generation pipeline's stage prompts. */
function summarizePropSchema(prop: PropSchema): string {
  if (prop.type === 'array') {
    const items = prop.items ? summarizePropSchema(prop.items) : 'string';
    const bounds = prop.minItems !== undefined || prop.maxItems !== undefined ? ` (${prop.minItems ?? 0}..${prop.maxItems ?? 'n'})` : '';
    return `${items}[]${bounds}`;
  }
  if (prop.type === 'object' && prop.properties) {
    const required = new Set(prop.required ?? []);
    const fields = Object.entries(prop.properties).map(([key, value]) => `${key}${required.has(key) ? '*' : ''}: ${summarizePropSchema(value)}`);
    return `{ ${fields.join(', ')} }`;
  }
  return prop.enum ? prop.enum.join('|') : prop.type;
}

export function summarizeLayoutSchema(layout: LayoutDef): string {
  const required = new Set(layout.schema.required);
  const fields = Object.entries(layout.schema.properties).map(([key, value]) => `${key}${required.has(key) ? '*' : ''}: ${summarizePropSchema(value)}`);
  return `${layout.id} { ${fields.join(', ')} }`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function issue(field: string | undefined, code: string, message: string, severity: 'error' | 'warning' = 'error', layout?: string): DeckIssue {
  return { ...(field ? { field } : {}), code, message, severity, ...(layout ? { layout } : {}) };
}

function validateValue(field: string, prop: PropSchema, value: unknown, issues: DeckIssue[], layoutId: string): void {
  const loose = prop as LoosePropSchema;
  if (prop.enum && !(typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? prop.enum.includes(value as string) : false)) {
    issues.push(issue(field, 'invalid-enum', `${field} must be one of: ${prop.enum.join(', ')}`, 'error', layoutId));
    return;
  }
  switch (prop.type) {
    case 'string': {
      if (typeof value !== 'string') {
        if (loose.allowNumber && typeof value === 'number' && Number.isFinite(value)) return;
        issues.push(issue(field, 'invalid-type', `${field} must be a string`, 'error', layoutId));
        return;
      }
      if (prop.maxLength !== undefined && value.length > prop.maxLength) {
        issues.push(issue(field, 'too-long', `${field} exceeds maxLength ${prop.maxLength}`, 'error', layoutId));
      } else if (value.length > LONG_TEXT_CHARS) {
        issues.push(issue(field, 'long-text', `${field} is long (${value.length} chars > ${LONG_TEXT_CHARS}); consider shortening`, 'warning', layoutId));
      }
      return;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) issues.push(issue(field, 'invalid-type', `${field} must be a number`, 'error', layoutId));
      return;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') issues.push(issue(field, 'invalid-type', `${field} must be a boolean`, 'error', layoutId));
      return;
    }
    case 'array': {
      if (!Array.isArray(value)) { issues.push(issue(field, 'invalid-type', `${field} must be an array`, 'error', layoutId)); return; }
      if (prop.minItems !== undefined && value.length < prop.minItems) issues.push(issue(field, 'too-few-items', `${field} needs at least ${prop.minItems} item(s), got ${value.length}`, 'error', layoutId));
      if (prop.maxItems !== undefined && value.length > prop.maxItems) issues.push(issue(field, 'too-many-items', `${field} allows at most ${prop.maxItems} item(s), got ${value.length}`, 'error', layoutId));
      if (prop.items) value.forEach((item, i) => validateValue(`${field}[${i}]`, prop.items!, item, issues, layoutId));
      return;
    }
    case 'object': {
      if (!isPlainObject(value)) { issues.push(issue(field, 'invalid-type', `${field} must be an object`, 'error', layoutId)); return; }
      validateObjectFields(field, prop, value, issues, layoutId);
      return;
    }
  }
}

function validateObjectFields(prefix: string, prop: PropSchema, value: Record<string, unknown>, issues: DeckIssue[], layoutId: string): void {
  const required = prop.required ?? [];
  for (const key of required) {
    if (!(key in value) || value[key] === undefined) {
      const field = prefix ? `${prefix}.${key}` : key;
      issues.push(issue(field, 'missing-required', `${field} is required`, 'error', layoutId));
    }
  }
  const props = prop.properties ?? {};
  for (const [key, val] of Object.entries(value)) {
    const field = prefix ? `${prefix}.${key}` : key;
    const sub = props[key];
    if (!sub) {
      issues.push(issue(field, 'unknown-field', `${field} is not a known field for layout ${layoutId}`, 'warning', layoutId));
      continue;
    }
    if (val !== undefined) validateValue(field, sub, val, issues, layoutId);
  }
}

export function validateSlideContent(layout: LayoutDef | string, content: unknown): DeckIssue[] {
  const def = typeof layout === 'string' ? getLayout(layout) : layout;
  if (!def) {
    return [issue(undefined, 'unknown-layout', `unknown layout: ${String(layout)}`)];
  }
  if (!isPlainObject(content)) {
    return [issue(undefined, 'invalid-type', `content for layout ${def.id} must be an object`, 'error', def.id)];
  }
  const issues: DeckIssue[] = [];
  // Top-level follows LayoutSchema (additionalProperties:false -> warning unknown-field)
  validateObjectFields('', { type: 'object', required: def.schema.required, properties: def.schema.properties }, content, issues, def.id);
  return issues.map((i) => ({ ...i, layout: def.id }));
}
