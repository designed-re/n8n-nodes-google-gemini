import {
	NodeApiError,
	NodeConnectionTypes,
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type IHttpRequestOptions,
	type INodeExecutionData,
	type INodeProperties,
	type INodeType,
	type INodeTypeDescription,
	type JsonObject,
} from 'n8n-workflow';

/**
 * Gemini Decision models only work with the Decisions API
 * (`POST /v1beta/decisions`); `generateContent` rejects them. They return
 * calibrated probabilities instead of text, so they can't back a chat model and
 * get this regular (main input/output) node instead.
 *
 * The endpoint is called over REST because the @google/genai 2.x line this
 * package depends on predates `client.decisions`.
 *
 * Docs: https://ai.google.dev/gemini-api/docs/decisions-api
 */

type QuestionType = 'noul' | 'choice' | 'score';

/** One entry of the "Questions" fixed collection. */
interface QuestionField {
	key: string;
	type: QuestionType;
	instructions: string;
	trueDescription?: string;
	falseDescription?: string;
	choices?: { values?: Array<{ key: string; description?: string }> };
	levels?: { values?: Array<{ description: string }> };
}

/** One entry of the "Media" fixed collection. */
interface MediaField {
	source: 'binary' | 'url';
	binaryPropertyName?: string;
	url?: string;
	mimeType?: string;
	resolution?: string;
}

const QUESTION_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Maps a MIME type to the Decisions API content block type. */
function contentTypeFor(mimeType: string): string | undefined {
	if (mimeType === 'application/pdf') return 'document';
	return /^(image|audio|video)\//.exec(mimeType)?.[1];
}

/** Converts the fixed-collection questions into the API's `questions` map. */
function buildQuestions(fields: QuestionField[]): IDataObject {
	const questions: IDataObject = {};

	for (const field of fields) {
		const key = field.key.trim();
		if (!QUESTION_KEY_PATTERN.test(key)) {
			throw new Error(
				`Invalid question key "${key}": use 1-64 letters, digits, underscores or hyphens`,
			);
		}
		if (Object.keys(questions).includes(key)) throw new Error(`Duplicate question key "${key}"`);
		if (!field.instructions.trim()) throw new Error(`Question "${key}" has no instructions`);

		const question: IDataObject = { type: field.type, instructions: field.instructions };

		if (field.type === 'noul') {
			const criteria: IDataObject = {};
			if (field.trueDescription) criteria.true_description = field.trueDescription;
			if (field.falseDescription) criteria.false_description = field.falseDescription;
			if (Object.keys(criteria).length > 0) question.criteria = criteria;
		} else if (field.type === 'choice') {
			const choices = field.choices?.values ?? [];
			const criteria: IDataObject = {};
			for (const choice of choices) {
				const option = choice.key.trim();
				if (!option) throw new Error(`Question "${key}" has an option without a name`);
				if (Object.keys(criteria).includes(option)) {
					throw new Error(`Question "${key}" has a duplicate option "${option}"`);
				}
				criteria[option] = choice.description ?? '';
			}
			if (choices.length < 2) throw new Error(`Question "${key}" needs at least 2 options`);
			question.criteria = criteria;
		} else {
			const levels = (field.levels?.values ?? []).map((level) => level.description);
			if (levels.length < 2) throw new Error(`Question "${key}" needs at least 2 levels`);
			if (levels.some((level) => !level.trim())) {
				throw new Error(`Question "${key}" has a level without a description`);
			}
			question.criteria = levels;
		}

		questions[key] = question;
	}

	return questions;
}

/** Accepts the JSON field as text, or as an object when set by an expression. */
function parseQuestionsJson(value: unknown): IDataObject {
	let parsed = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch (error) {
			throw new Error(`Questions (JSON) is not valid JSON: ${(error as Error).message}`);
		}
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new Error('Questions (JSON) must be an object that maps question keys to questions');
	}
	return parsed as IDataObject;
}

/** Builds the shared `input`: a plain string, or content blocks with media. */
async function buildInput(ctx: IExecuteFunctions, itemIndex: number): Promise<string | IDataObject[]> {
	const text = String(ctx.getNodeParameter('text', itemIndex, '') ?? '');
	const media = ctx.getNodeParameter('media.values', itemIndex, []) as MediaField[];

	if (media.length === 0) {
		if (!text.trim()) throw new Error('Provide some text or at least one media input');
		return text;
	}

	const blocks: IDataObject[] = [];
	if (text.trim()) blocks.push({ type: 'text', text });

	for (const entry of media) {
		const block: IDataObject = {};
		let mimeType = entry.mimeType?.trim() ?? '';

		if (entry.source === 'binary') {
			const property = entry.binaryPropertyName ?? 'data';
			const binary = ctx.helpers.assertBinaryData(itemIndex, property);
			const buffer = await ctx.helpers.getBinaryDataBuffer(itemIndex, property);
			mimeType = mimeType || binary.mimeType;
			block.data = buffer.toString('base64');
		} else {
			block.uri = entry.url?.trim();
			if (!block.uri) throw new Error('A media input has no URL');
			if (!mimeType) throw new Error(`Set the MIME type of ${String(block.uri)}`);
		}

		// Drop parameters such as "; charset=binary".
		mimeType = mimeType.split(';')[0].trim().toLowerCase();
		const type = contentTypeFor(mimeType);
		if (!type) {
			throw new Error(
				`Unsupported media type "${mimeType}": use an image, audio, video or PDF file`,
			);
		}

		block.type = type;
		block.mime_type = mimeType;
		// Audio blocks don't accept a resolution.
		if (entry.resolution && type !== 'audio') block.resolution = entry.resolution;
		blocks.push(block);
	}

	return blocks;
}

const mediaProperty: INodeProperties = {
	displayName: 'Media',
	name: 'media',
	type: 'fixedCollection',
	typeOptions: { multipleValues: true },
	placeholder: 'Add Media',
	default: {},
	description: 'Images, audio, video or PDFs to evaluate together with the text',
	options: [
		{
			displayName: 'Media',
			name: 'values',
			values: [
				{
					displayName: 'Source',
					name: 'source',
					type: 'options',
					options: [
						{ name: 'Binary File', value: 'binary' },
						{ name: 'URL', value: 'url' },
					],
					default: 'binary',
				},
				{
					displayName: 'Input Data Field Name',
					name: 'binaryPropertyName',
					type: 'string',
					default: 'data',
					displayOptions: { show: { source: ['binary'] } },
					description: 'The name of the input field containing the binary file',
				},
				{
					displayName: 'URL',
					name: 'url',
					type: 'string',
					default: '',
					displayOptions: { show: { source: ['url'] } },
					description: 'A public or signed HTTPS URL, a Gemini Files API URI, or a YouTube URL',
				},
				{
					displayName: 'MIME Type',
					name: 'mimeType',
					type: 'string',
					default: '',
					placeholder: 'e.g. image/png',
					description:
						'Required for URLs (use video/mp4 for YouTube). For binary files, leave empty to use the type of the file.',
				},
				{
					displayName: 'Resolution',
					name: 'resolution',
					type: 'options',
					options: [
						{ name: 'Default', value: '' },
						{ name: 'High', value: 'high' },
						{ name: 'Low', value: 'low' },
						{ name: 'Medium', value: 'medium' },
						{ name: 'Ultra High (Images Only)', value: 'ultra_high' },
					],
					default: '',
					description: 'Lower resolutions use fewer tokens. Ignored for audio.',
				},
			],
		},
	],
};

const questionsProperty: INodeProperties = {
	displayName: 'Questions',
	name: 'questions',
	type: 'fixedCollection',
	typeOptions: { multipleValues: true },
	placeholder: 'Add Question',
	default: {},
	required: true,
	displayOptions: { show: { questionsMode: ['fields'] } },
	options: [
		{
			displayName: 'Question',
			name: 'values',
			values: [
				{
					displayName: 'Key',
					name: 'key',
					type: 'string',
					default: '',
					placeholder: 'e.g. is_damaged',
					description:
						'Name of the answer in the output. Letters, digits, underscores and hyphens only. The model does not see it.',
				},
				{
					displayName: 'Type',
					name: 'type',
					type: 'options',
					options: [
						{
							name: 'Choice',
							value: 'choice',
							description: 'Pick one option from a fixed list',
						},
						{
							name: 'Score',
							value: 'score',
							description: 'Rate the input on an ordered scale',
						},
						{
							name: 'Yes / No',
							value: 'noul',
							description: 'Probability that the answer is yes',
						},
					],
					default: 'noul',
				},
				{
					displayName: 'Instructions',
					name: 'instructions',
					type: 'string',
					typeOptions: { rows: 2 },
					default: '',
					placeholder: 'e.g. Did the item arrive damaged?',
					description: 'The full question to answer about the input',
				},
				{
					displayName: 'Yes Means',
					name: 'trueDescription',
					type: 'string',
					default: '',
					displayOptions: { show: { type: ['noul'] } },
					description: 'Optional description of when the answer is yes',
				},
				{
					displayName: 'No Means',
					name: 'falseDescription',
					type: 'string',
					default: '',
					displayOptions: { show: { type: ['noul'] } },
					description: 'Optional description of when the answer is no',
				},
				{
					displayName: 'Options',
					name: 'choices',
					type: 'fixedCollection',
					typeOptions: { multipleValues: true },
					placeholder: 'Add Option',
					default: {},
					displayOptions: { show: { type: ['choice'] } },
					description: 'The options to pick from (2 to 255)',
					options: [
						{
							displayName: 'Option',
							name: 'values',
							values: [
								{
									displayName: 'Name',
									name: 'key',
									type: 'string',
									default: '',
									placeholder: 'e.g. billing',
								},
								{
									displayName: 'Description',
									name: 'description',
									type: 'string',
									default: '',
									placeholder: 'e.g. Payments, invoices, and refunds',
									description: 'When this option applies. Can be empty if the name is clear.',
								},
							],
						},
					],
				},
				{
					displayName: 'Levels',
					name: 'levels',
					type: 'fixedCollection',
					typeOptions: { multipleValues: true, sortable: true },
					placeholder: 'Add Level',
					default: {},
					displayOptions: { show: { type: ['score'] } },
					description: 'The levels from lowest to highest (2 to 255). The first level scores 0.',
					options: [
						{
							displayName: 'Level',
							name: 'values',
							values: [
								{
									displayName: 'Description',
									name: 'description',
									type: 'string',
									default: '',
									placeholder: 'e.g. Fully blocked with no workaround',
								},
							],
						},
					],
				},
			],
		},
	],
};

export class GeminiDecision implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Google Gemini Decision',
		name: 'geminiDecision',
		icon: 'file:google.svg',
		group: ['transform'],
		version: 1,
		description:
			'Answer yes/no, choice and score questions with calibrated probabilities using Gemini Decision models',
		defaults: {
			name: 'Google Gemini Decision',
		},
		codex: {
			categories: ['AI'],
			resources: {
				primaryDocumentation: [{ url: 'https://ai.google.dev/gemini-api/docs/decisions-api' }],
			},
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'intrvlsGooglePalmApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Model',
				name: 'model',
				type: 'options',
				options: [
					{ name: 'Gemini Decision 2', value: 'gemini-decision-2' },
					{ name: 'Gemini Decision 1', value: 'gemini-decision-1' },
				],
				default: 'gemini-decision-2',
				description:
					'The decision model to use. Re-tune your thresholds when you switch models, because their probabilities differ.',
			},
			{
				displayName: 'Text',
				name: 'text',
				type: 'string',
				typeOptions: { rows: 4 },
				default: '',
				placeholder: 'e.g. The mug I ordered arrived cracked.',
				description: 'The text to evaluate. Shared by all questions.',
			},
			mediaProperty,
			{
				displayName: 'Define Questions',
				name: 'questionsMode',
				type: 'options',
				options: [
					{ name: 'Using Fields Below', value: 'fields' },
					{ name: 'Using JSON', value: 'json' },
				],
				default: 'fields',
			},
			questionsProperty,
			{
				displayName: 'Questions (JSON)',
				name: 'questionsJson',
				type: 'json',
				typeOptions: { rows: 10 },
				default:
					'{\n  "is_damaged": {\n    "type": "noul",\n    "instructions": "Did the item arrive damaged?"\n  }\n}',
				required: true,
				displayOptions: { show: { questionsMode: ['json'] } },
				description:
					'The questions map in the format of the <a href="https://ai.google.dev/gemini-api/docs/decisions-api">Decisions API</a>',
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const credentials = await this.getCredentials('intrvlsGooglePalmApi', i);
				const host = String(credentials.host).replace(/\/+$/, '');

				const questions =
					this.getNodeParameter('questionsMode', i) === 'json'
						? parseQuestionsJson(this.getNodeParameter('questionsJson', i))
						: buildQuestions(this.getNodeParameter('questions.values', i, []) as QuestionField[]);
				if (Object.keys(questions).length === 0) throw new Error('Add at least one question');

				const options: IHttpRequestOptions = {
					method: 'POST',
					url: `${host}/v1beta/decisions`,
					body: {
						model: this.getNodeParameter('model', i) as string,
						input: await buildInput(this, i),
						questions,
					},
					json: true,
					// Read error responses here so that the API's own message, which names
					// the broken rule or safety block, reaches the user.
					returnFullResponse: true,
					ignoreHttpStatusErrors: true,
				};
				const response = await this.helpers.httpRequestWithAuthentication.call(
					this,
					'intrvlsGooglePalmApi',
					options,
				);

				if (response.statusCode >= 400) {
					const apiError = response.body?.error;
					throw new NodeApiError(this.getNode(), { error: apiError ?? null } as JsonObject, {
						message: apiError?.message ?? `Gemini returned HTTP ${response.statusCode}`,
						description: apiError?.status ?? apiError?.code?.toString(),
						httpCode: String(response.statusCode),
						itemIndex: i,
					});
				}

				returnData.push({ json: response.body as IDataObject, pairedItem: { item: i } });
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({ json: { error: error.message }, pairedItem: { item: i } });
					continue;
				}
				if (error instanceof NodeApiError) throw error;
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}

		return [returnData];
	}
}
