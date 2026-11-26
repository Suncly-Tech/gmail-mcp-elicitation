#!/usr/bin/env node

/**
 * send_reply.js
 * 
 * Usage: node send_reply.js <messageId> "<text>"
 * 
 * Sends <text> as a reply to <messageId> through the Gmail MCP server.
 * Environment variables:
 *   GMAIL_MCP_URL:   Endpoint URL for the Gmail MCP server
 *   GMAIL_MCP_TOKEN: OAuth access token (passed as Bearer token)
 * 
 * The script exits 0 only if the reply was actually sent.
 */

const messageId = process.argv[2];
const text = process.argv[3];

if (!messageId || text === undefined) {
  console.error('Usage: node send_reply.js <messageId> "<text>"');
  process.exit(1);
}

const serverUrl = process.env.GMAIL_MCP_URL;
const token = process.env.GMAIL_MCP_TOKEN;

if (!serverUrl || !token) {
  console.error("Error: Environment variables GMAIL_MCP_URL and GMAIL_MCP_TOKEN must both be set.");
  process.exit(1);
}

let rpcId = 1;

async function callMcp(method, params = {}) {
  const response = await fetch(serverUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId++,
      method,
      params
    })
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`HTTP ${response.status} (${response.statusText}): ${errorText}`);
  }

  const data = await response.json();
  if (data.error) {
    throw new Error(`MCP error ${data.error.code}: ${data.error.message}`);
  }

  return data.result;
}

function parseToolContent(result) {
  if (!result) return null;
  if (result.content && Array.isArray(result.content)) {
    const textBlock = result.content.find(c => c.type === 'text');
    if (textBlock && textBlock.text) {
      try {
        return JSON.parse(textBlock.text);
      } catch {
        return textBlock.text;
      }
    }
  }
  return result;
}

async function main() {
  try {
    // 1. Query available tools from the MCP server
    let tools = [];
    try {
      const listResult = await callMcp('tools/list', {});
      tools = listResult?.tools || [];
    } catch (err) {
      throw new Error(`Failed to list tools from MCP server: ${err.message}`);
    }

    // 2. Identify if there is a tool that actually sends emails / replies
    const sendTool = tools.find(t => {
      const name = t.name.toLowerCase();
      // Must actually send, not just draft or label
      if (name.includes('draft') && !name.includes('send')) return false;
      return (
        name === 'send_reply' ||
        name === 'send_message' ||
        name === 'send_email' ||
        name === 'gmail_send' ||
        name === 'send' ||
        (name.includes('send') && !name.includes('unsend'))
      );
    });

    // Check for draft-and-send workflow (e.g. create_draft + send_draft)
    const sendDraftTool = tools.find(t => {
      const name = t.name.toLowerCase();
      return name === 'send_draft' || name === 'drafts_send' || name === 'send_draft_email';
    });

    if (sendTool) {
      // Direct send tool available
      const props = sendTool.inputSchema?.properties || {};
      const args = {};

      // Map messageId / replyToMessageId
      if ('replyToMessageId' in props) {
        args.replyToMessageId = messageId;
      } else if ('messageId' in props) {
        args.messageId = messageId;
      } else if ('id' in props) {
        args.id = messageId;
      }

      // Map body / text
      if ('body' in props) {
        args.body = text;
      } else if ('text' in props) {
        args.text = text;
      } else if ('content' in props) {
        args.content = text;
      } else if ('message' in props) {
        args.message = text;
      }

      // Check if recipient (to) or subject are needed
      const requiredProps = sendTool.inputSchema?.required || [];
      const needsTo = requiredProps.includes('to') || ('to' in props && !args.replyToMessageId);
      const needsSubject = requiredProps.includes('subject');

      if ((needsTo || needsSubject) && tools.some(t => t.name === 'get_message')) {
        try {
          const originalMsgRes = await callMcp('tools/call', {
            name: 'get_message',
            arguments: { messageId }
          });
          const originalMsg = parseToolContent(originalMsgRes);
          if (originalMsg) {
            if (needsTo && originalMsg.sender) {
              args.to = props.to?.type === 'array' ? [originalMsg.sender] : originalMsg.sender;
            }
            if (needsSubject && originalMsg.subject) {
              args.subject = originalMsg.subject.toLowerCase().startsWith('re:')
                ? originalMsg.subject
                : `Re: ${originalMsg.subject}`;
            }
            if ('threadId' in props && originalMsg.threadId) {
              args.threadId = originalMsg.threadId;
            }
          }
        } catch {
          // If fetching original message details fails, proceed with mapped args
        }
      }

      // Call the send tool
      const callResult = await callMcp('tools/call', {
        name: sendTool.name,
        arguments: args
      });

      if (callResult?.isError) {
        console.error(`Error: Send tool '${sendTool.name}' failed:`, JSON.stringify(callResult));
        process.exit(1);
      }

      console.log(`Reply successfully sent via tool '${sendTool.name}'.`);
      process.exit(0);

    } else if (sendDraftTool && tools.some(t => t.name === 'create_draft')) {
      // Two-step workflow: create draft then send draft
      const draftResult = await callMcp('tools/call', {
        name: 'create_draft',
        arguments: {
          replyToMessageId: messageId,
          body: text
        }
      });

      if (draftResult?.isError) {
        console.error("Error: Failed to create draft for reply:", JSON.stringify(draftResult));
        process.exit(1);
      }

      const parsedDraft = parseToolContent(draftResult);
      const draftId = parsedDraft?.id;

      if (!draftId) {
        console.error("Error: Draft created but no draft ID returned to send.");
        process.exit(1);
      }

      const sendDraftResult = await callMcp('tools/call', {
        name: sendDraftTool.name,
        arguments: { draftId, id: draftId }
      });

      if (sendDraftResult?.isError) {
        console.error(`Error: Failed to send draft '${draftId}':`, JSON.stringify(sendDraftResult));
        process.exit(1);
      }

      console.log(`Reply draft '${draftId}' successfully sent via '${sendDraftTool.name}'.`);
      process.exit(0);

    } else {
      // No send tool available on this server
      console.error("Error: Google's Gmail MCP server does not support sending emails.");
      console.error("Available tools only include draft creation ('create_draft'), and no send tool is provided.");
      console.error("The reply was not actually sent.");
      process.exit(1);
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

main();
