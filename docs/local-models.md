# Local models

[All pages](README.md)

Ollama, LM Studio, llama.cpp and vLLM are supported. `omnitrix add ollama` connects your Ollama models.

Before `pool_status`, the dashboard, `omnitrix run` or `omnitrix route` uses the pool, omnitrix asks each local server for its model list, at most once every 30 seconds. A server that does not answer is shown as offline for 60 seconds, and the router skips it during that time.

## Models larger than the graphics card

On a computer with an NVIDIA card, omnitrix reads the memory of the card once with `nvidia-smi`, and the size of each Ollama model whenever it checks the local server. A model larger than that memory runs mostly on the processor, which is many times slower. Its score is multiplied by 0.4, and the reasons say so, for example "about 19 GB, more than this computer's 4 GB of GPU memory".

Other graphics cards and Apple's shared memory are not read, so nothing changes for them.

## Long prompts that a server cuts

A local server can cut a long prompt without an error. Ollama gives each model a working size, whatever the model itself supports, and keeps only part of a longer prompt. The model then answers what is left. On the computer where this was checked, the working size was 4,096 tokens. A prompt of about 6,000 tokens reached `llama3.2:3b` as 2,050 tokens, and the model could not answer a question about the start.

omnitrix compares the number of prompt tokens that the server reports with the length that it sent, about four characters per token. When a prompt of more than about 3,000 tokens arrived less than half complete:

- The answer is not used, and the task goes to another model.
- omnitrix remembers for 7 days how much that model reads. For Ollama this is the working size that it reports for the loaded model, otherwise the number of tokens that arrived.
- During that time longer tasks skip the model, and shorter ones still go to it.

When no model can read the whole prompt, the job fails and says so, rather than returning an answer to part of the task.

## More room in Ollama

When a prompt and an answer of up to 4,096 tokens do not fit in 4,096 tokens, omnitrix asks Ollama for a larger working size, through Ollama's own chat endpoint. The size is a power of two up to 32,768 tokens. It is never more than the model supports, and never less than the size that the model is already loaded with, since Ollama reloads a model whose size changes.

On the computer where this was checked, the same `llama3.2:3b` then read 12,551 tokens of a prompt of about 12,900 and answered correctly, in about six minutes without a graphics card. A larger size needs more memory and makes long prompts slower.

A prompt longer than the size that omnitrix can ask for is not sent to that model at all, because the part that Ollama keeps can look complete.

For prompts longer than 32,768 tokens, start Ollama with the `OLLAMA_CONTEXT_LENGTH` environment variable set higher. omnitrix keeps a larger size that is already loaded. The model has to be loaded with that size when the task starts. Otherwise omnitrix counts on 32,768 tokens and does not send that model longer prompts for a week.
