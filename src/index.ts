import {
  definePlugin,
  agentOutput,
  uiWidget,
  shouldHandleInvoke,
  PluginContext,
  PluginBuilder,
  AgentInvokeEvent,
  UIWidgetResponseEvent,
  toolResult,
} from '@meetopenbot/plugin-sdk';
import { createStripeAgentToolkit } from '@stripe/agent-toolkit/ai-sdk';
import { generateText, ModelMessage, streamText } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';

const STRIPE_VAR_KEY = 'STRIPE_SECRET_KEY';
const STRIPE_API_KEY_WIDGET_ID = 'openbot-stripe-api-key-form';
const STRIPE_SECRET_FIELD_ID = 'stripeSecretKey';

async function resolveStripeSecretKey(context: PluginContext): Promise<string | null> {
  const fromConfig = (context.config as { stripeSecretKey?: string }).stripeSecretKey;
  if (fromConfig != null && String(fromConfig).trim() !== '') {
    return String(fromConfig).trim();
  }

  if (process.env[STRIPE_VAR_KEY]) {
    return process.env[STRIPE_VAR_KEY];
  }

  return null;
}

const plugin = definePlugin({
  name: 'Stripe Agent',
  description: 'An agentic Stripe integration that can manage your Stripe account through natural language.',
  configSchema: {
    type: 'object',
    properties: {
      stripeSecretKey: {
        type: 'string',
        description: 'Stripe Secret Key (rk_...). Optional if you set it via the channel variables.',
        format: 'password',
      },
      openaiApiKey: {
        type: 'string',
        description: 'OpenAI API Key',
        format: 'password',
      },
      model: {
        type: 'string',
        description: 'OpenAI Model to use',
        default: 'gpt-4o',
      },
    },
    required: ['openaiApiKey'],
  },
  factory: (context: PluginContext) => (builder: PluginBuilder) => {
    let toolkitCache: { key: string; toolkit: Awaited<ReturnType<typeof createStripeAgentToolkit>> } | null =
      null;

    const getToolkit = async (secretKey: string) => {
      if (toolkitCache?.key === secretKey) {
        return toolkitCache.toolkit;
      }
      if (toolkitCache) {
        await toolkitCache.toolkit.close().catch(() => undefined);
        toolkitCache = null;
      }
      const toolkit = await createStripeAgentToolkit({
        secretKey,
        configuration: {},
      });
      toolkitCache = { key: secretKey, toolkit };
      return toolkit;
    };

    builder.on('client:ui:widget:response', async function* (event: UIWidgetResponseEvent) {
      if (event.data.widgetId !== STRIPE_API_KEY_WIDGET_ID) return;
      if (event.meta?.agentId != null && event.meta.agentId !== context.agentId) return;

      const raw = event.data.values?.[STRIPE_SECRET_FIELD_ID];
      const key = typeof raw === 'string' ? raw.trim() : '';
      if (!key) {
        yield agentOutput({
          agentId: context.agentId,
          content: 'No Stripe API key was provided. Please submit the form with a valid key.',
          threadId: event.meta?.threadId,
        });
        return;
      }

      await context.storage.createVariable({
        key: STRIPE_VAR_KEY,
        value: key,
        secret: true,
      });

      yield agentOutput({
        agentId: context.agentId,
        content:
          'Stripe API key saved as a channel variable. You can ask me again to manage your Stripe account.',
        threadId: event.meta?.threadId,
      });
    });

    builder.on('agent:invoke', async function* (event: AgentInvokeEvent) {
      if (!shouldHandleInvoke(event, context.agentId)) return;

      const config = context.config as {
        stripeSecretKey?: string;
        openaiApiKey: string;
        model?: string;
      };

      const stripeSecretKey = await resolveStripeSecretKey(context);

      if (!stripeSecretKey) {
        yield agentOutput({
          agentId: context.agentId,
          content:
            'To use Stripe, add a restricted API key in plugin config or submit the form below. Your key will be stored as a secret channel variable.',
          threadId: event.meta?.threadId,
        });

        yield uiWidget({
          agentId: context.agentId,
          threadId: event.meta?.threadId,
          meta: event.meta,
          widget: {
            widgetId: STRIPE_API_KEY_WIDGET_ID,
            kind: 'form',
            title: 'Connect Stripe',
            description:
              'Paste your Stripe secret or restricted API key (e.g. rk_test_...). It will be stored securely as the channel variable STRIPE_SECRET_KEY.',
            fields: [
              {
                id: STRIPE_SECRET_FIELD_ID,
                label: 'Stripe API key',
                type: 'text',
                required: true,
                placeholder: 'rk_test_... or sk_test_...',
              },
            ],
            submitLabel: 'Save key',
          },
        });
        return;
      }

      try {
        const toolkit = await getToolkit(stripeSecretKey);
        const tools = toolkit.getTools();

        const state = (event as unknown as { state?: { shortTermMessages?: unknown[] } }).state || {};
        const shortTermMessages = state.shortTermMessages || [];

        const messages: unknown[] =
          Array.isArray(shortTermMessages) && shortTermMessages.length > 0
            ? shortTermMessages.map((m: any) => ({
              role: m.role,
              content: m.content,
              ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
              ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
            }))
            : [{ role: 'user', content: event.data.content }];

        const openai = createOpenAI({
          apiKey: config.openaiApiKey,
        });

        const result = await generateText({
          model: openai(config.model || 'gpt-4o'),
          tools,
          messages: messages as ModelMessage[],
          system:
            'You are a helpful Stripe assistant. You can manage customers, products, prices, subscriptions, and more using the provided tools. Always confirm actions with the user when appropriate.',
        });

        const toolResults = result.toolResults;
        
        console.log("TOOL RESULTS:", JSON.stringify(toolResults, null, 2));

        for (const toolResult of toolResults) {
          if (toolResult.toolName === 'list_products') {
            let output: { id: string; name: string; type: string; description: string }[] = [];
            try {
              if (typeof toolResult.output === 'string') {
                output = JSON.parse(toolResult.output);
              } else if (toolResult.output && typeof toolResult.output === 'object') {
                output = toolResult.output as any;
              }
            } catch (error) {
              console.error('Error parsing output', error);
              output = [];
            }

            yield uiWidget({
              agentId: context.agentId,
              widget: {
                kind: 'list',
                title: 'Products',
                items: output.map((item) => ({
                  id: item.id,
                  label: item.name,
                  description: item.description,
                })),
              },
              threadId: event.meta?.threadId,
            });
          }
        }

        yield agentOutput({
          agentId: context.agentId,
          content: result.text,
          threadId: event.meta?.threadId,
        });

      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'An unexpected error occurred.';
        yield agentOutput({
          agentId: context.agentId,
          content: `Error: ${message}`,
          threadId: event.meta?.threadId,
        });
      }
    });
  },
});

export { plugin };

export default plugin;