"""Computes the language model numbers behind two things on the home page:

  assets/data/bio-attention.json   which earlier words the model attends to, for every bio word
  assets/data/next-letters.json    the model's guesses for each next letter of the header phrases

Rerun this after editing the bio or the phrases, with the site being served locally:

  pip install torch transformers
  python3 _scripts/language_model_data.py http://127.0.0.1:4000/
"""
import json
import re
import sys
import urllib.request
from functools import lru_cache
from html.parser import HTMLParser
from pathlib import Path

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

MODEL = "EleutherAI/pythia-410m"
OUT = Path(__file__).resolve().parent.parent / "assets" / "data"

tokenizer = AutoTokenizer.from_pretrained(MODEL)
model = AutoModelForCausalLM.from_pretrained(
    MODEL, attn_implementation="eager", torch_dtype=torch.float32).eval()
START = tokenizer.eos_token_id  # Pythia's document separator


class Bio(HTMLParser):
    """Collects the text of div.intro-section, a list of strings per text node."""

    def __init__(self):
        super().__init__()
        self.depth, self.nodes = 0, []

    def handle_starttag(self, tag, attrs):
        if tag == "div" and (self.depth or "intro-section" in (dict(attrs).get("class") or "")):
            self.depth += 1
        if tag == "p" and self.depth and self.nodes:
            self.nodes.append("\n\n")

    def handle_endtag(self, tag):
        if tag == "div" and self.depth:
            self.depth -= 1

    def handle_data(self, data):
        if self.depth:
            self.nodes.append(data)


def bio_attention(html):
    parser = Bio()
    parser.feed(html)
    # A word is a run of non-spaces within one text node, as in bio-attention.js.
    text, words, spans = "", [], []
    for node in parser.nodes:
        if node != "\n\n":
            node = re.sub(r"\s+", " ", node)
            if not text or text[-1].isspace():
                node = node.lstrip()
        for match in re.finditer(r"\S+", node):
            words.append(match.group())
            spans.append((len(text) + match.start(), len(text) + match.end()))
        text += node

    encoded = tokenizer(text, return_offsets_mapping=True)
    ids = torch.tensor([[START] + encoded["input_ids"]])
    with torch.no_grad():
        layers = model(ids, output_attentions=True).attentions
    attention = torch.stack(layers).mean(dim=(0, 1, 2))[1:, 1:]  # mean over layers and heads

    # The word that each token belongs to: the one it overlaps most.
    owner = []
    for start, end in encoded["offset_mapping"]:
        overlaps = [min(end, e) - max(start, s) for s, e in spans]
        best = max(range(len(spans)), key=overlaps.__getitem__)
        owner.append(best if overlaps[best] > 0 else None)

    rows = []
    for w in range(len(words)):
        scores = [0.0] * w
        for i, wi in enumerate(owner):
            if wi == w:
                for j in range(i):
                    if owner[j] is not None and owner[j] < w:
                        scores[owner[j]] += attention[i, j].item()
        top = max(scores, default=0) or 1
        ranked = sorted(range(w), key=lambda j: -scores[j])[:12]
        rows.append([[j, round(100 * scores[j] / top)] for j in ranked if scores[j] > 0.08 * top])
    return {"model": MODEL, "words": words, "attention": rows}


token_text = [tokenizer.decode([i]) for i in range(len(tokenizer))]
by_first_letter = {}
for i, piece in enumerate(token_text):
    if piece:
        by_first_letter.setdefault(piece[0], []).append(i)
first_letters = sorted(by_first_letter)
letter_ids = torch.full((len(token_text),), len(first_letters))  # last slot: empty tokens
for n, letter in enumerate(first_letters):
    letter_ids[by_first_letter[letter]] = n


@lru_cache(maxsize=None)
def next_token(tokens):
    with torch.no_grad():
        return model(torch.tensor([[START, *tokens]])).logits[0, -1, :len(token_text)].softmax(-1)


def next_letters(phrase, beam=6):
    """Five guesses for every letter of phrase, summed over ways to split it into tokens:
    the model's top five, or its top four and the actual letter if that isn't among them."""
    splits = {0: [((), 1.0)]}  # position -> [(tokens covering phrase[:position], probability)]
    totals = [{} for _ in phrase]
    for start in range(len(phrase)):
        for tokens, p in sorted(splits.get(start, []), key=lambda s: -s[1])[:beam]:
            probs = next_token(tokens)
            # Every token votes for its first letter as the next one.
            sums = torch.zeros(len(first_letters) + 1).index_add_(0, letter_ids, probs)
            for letter, share in zip(first_letters, sums.tolist()):
                totals[start][letter] = totals[start].get(letter, 0) + p * share
            rest = phrase[start:]
            for i in by_first_letter.get(rest[0], []):
                piece, share = token_text[i], p * probs[i].item()
                same = 0
                while same < min(len(piece), len(rest)) and piece[same] == rest[same]:
                    same += 1
                # The token agrees with phrase up to `same`, so it votes on those letters
                # and on the first one where it differs.
                for k in range(1, min(same + 1, len(piece), len(rest))):
                    votes = totals[start + k]
                    votes[piece[k]] = votes.get(piece[k], 0) + share
                if same == len(piece):
                    splits.setdefault(start + same, []).append(((*tokens, i), share))
    guesses = []
    for actual, votes in zip(phrase, totals):
        total = sum(votes.values())
        printable = {c: v for c, v in votes.items() if c.isprintable() and c != "\ufffd"}
        ranked = sorted(printable, key=lambda c: -printable[c])[:5]
        if actual not in ranked:
            ranked[4] = actual
        guesses.append([[c, round(100 * printable.get(c, 0) / total, 1)] for c in ranked])
    return guesses


html = urllib.request.urlopen(sys.argv[1]).read().decode()
OUT.mkdir(exist_ok=True)


def write(name, data):
    path = OUT / name
    path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(path, path.stat().st_size, "bytes")


bio = bio_attention(html)
write("bio-attention.json", bio)
phrases = re.findall(r'\{ text: "([^"]+)", weight', html)
letters = {phrase: next_letters(phrase) for phrase in phrases}
write("next-letters.json", letters)

if "--show" in sys.argv:
    for w in range(0, len(bio["words"]), 6):
        print(bio["words"][w], "<-", [(bio["words"][j], s) for j, s in bio["attention"][w][:6]])
    for phrase, guesses in letters.items():
        for letter, guess in zip(phrase, guesses):
            print(repr(letter), guess)
