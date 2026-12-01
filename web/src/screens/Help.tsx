import { useState } from 'react';
import { CONFIG } from '../config';
import { Icon } from '../ui';
import { setLang, t, useLang, type Lang } from '../i18n';

/**
 * The help page (#/help): short answers, folded until opened, and the known limits.
 * Text is here in each language, not in the dictionaries: whole answers read better written
 * than pieced together. A language missing an answer shows the English one.
 */
type Text = { en: string; zh?: string };
type Item = { id: string; q: Text; a: Text[] };
type Section = { title: Text; items: Item[] };

const home = CONFIG.homeRepo;

const HELP: Section[] = [
  {
    title: { en: 'Getting started', zh: '入门' },
    items: [
      {
        id: 'what',
        q: { en: 'What is Chat over GitHub?', zh: 'Chat over GitHub 是什么？' },
        a: [
          { en: 'A private chat app with no chat server of its own. Each chat is a private repo on GitHub, and messages are encrypted in your browser before they are saved there, so only the people in the chat can read them.', zh: '一个没有自己聊天服务器的私密聊天应用。每个聊天都是 GitHub 上的一个私有仓库，消息在保存之前就已在你的浏览器里加密，所以只有聊天里的人能读到。' },
        ],
      },
      {
        id: 'home',
        q: { en: `Why do I need a ${home} repo and the GitHub App?`, zh: `为什么需要 ${home} 仓库和 GitHub 应用？` },
        a: [
          { en: `GitHub lets an app into only the repos you pick, and you have to pick at least one. ${home} is that one: it holds your encrypted settings and the encrypted backup of your key.`, zh: `GitHub 只允许应用访问你选定的仓库，而且至少要选一个。${home} 就是这一个：里面存放你加密后的设置和密钥的加密备份。` },
          { en: 'Chats you start later are added to the app by themselves. The app never sees your other repos.', zh: '之后你发起的聊天会自动加入应用的授权范围。应用看不到你的其他仓库。' },
        ],
      },
      {
        id: 'start',
        q: { en: 'How do I start a chat?', zh: '怎样发起聊天？' },
        a: [
          { en: 'Press the pencil button above the chat list and type a GitHub username. They get an invitation, and the chat opens for them when they accept it in this app. For a group, choose New group.', zh: '点聊天列表上方的铅笔按钮，输入对方的 GitHub 用户名。对方会收到邀请，在本应用里接受后聊天就会打开。要建群，选“新建群组”。' },
          { en: 'If they don’t use the app yet, send them its address.', zh: '如果对方还没用过本应用，把这个网址发给他们。' },
        ],
      },
      {
        id: 'pending',
        q: { en: 'Why is my invitation still pending?', zh: '为什么我的邀请一直在等待？' },
        a: [
          { en: 'The other person hasn’t accepted yet. They have to open Chat over GitHub and press Accept there, so their app can join the encryption.', zh: '对方还没有接受。他们需要打开 Chat over GitHub，在里面点“接受”，这样他们的应用才能加入加密。' },
          { en: 'In a group you can write right away; people read it once they join. A direct chat opens when the other person joins.', zh: '在群组里你可以马上发消息，成员加入后就能读到。私聊要等对方加入后才能开始。' },
          { en: 'GitHub invitations run out after 7 days. Use Resend or Invite again in the chat’s info.', zh: 'GitHub 邀请 7 天后失效。可以在聊天信息里点“重新发送”或“再次邀请”。' },
        ],
      },
    ],
  },
  {
    title: { en: 'Your key and devices', zh: '密钥和设备' },
    items: [
      {
        id: 'code',
        q: { en: 'What is the recovery code for?', zh: '恢复码有什么用？' },
        a: [
          { en: 'It opens the encrypted backup of your key. You need it to use your account on a new browser, or after clearing this one.', zh: '它用来打开你密钥的加密备份。在新浏览器上使用账号，或清除了当前浏览器的数据之后，都需要它。' },
          { en: 'Nobody can reset it for you, so keep it somewhere safe, such as a password manager.', zh: '没有人能替你重置它，请妥善保存，比如放在密码管理器里。' },
        ],
      },
      {
        id: 'passkey',
        q: { en: 'What does a passkey do?', zh: '通行密钥（passkey）有什么用？' },
        a: [
          { en: 'It is optional. A passkey (Touch ID, Face ID, Windows Hello or a password manager) can stand in for the recovery code on a new browser, and can lock the app on this browser when you step away. Both are in Settings.', zh: '它是可选的。通行密钥（Touch ID、Face ID、Windows Hello 或密码管理器）可以在新浏览器上代替恢复码，也可以在你离开时锁住本浏览器上的应用。两者都在“设置”里。' },
          { en: 'Keep the recovery code too: passkeys work only on this address.', zh: '恢复码也要保留：通行密钥只在这个网址上有效。' },
        ],
      },
      {
        id: 'browser',
        q: { en: 'What happens on a new browser?', zh: '换一个新浏览器会怎样？' },
        a: [
          { en: 'Sign in, then enter your recovery code or use your passkey. The browser then joins your chats by itself.', zh: '登录后输入恢复码或使用通行密钥，这个浏览器就会自动加入你的聊天。' },
          { en: 'It can’t read messages sent before it joined. Those stay on your other browsers. Your chat list, contacts and settings sync across browsers.', zh: '它读不到加入之前的消息，这些消息留在你的其他浏览器上。聊天列表、联系人和设置会在浏览器之间同步。' },
        ],
      },
      {
        id: 'lost',
        q: { en: 'I lost my recovery code. What now?', zh: '恢复码丢了怎么办？' },
        a: [
          { en: 'If you are still signed in on another browser, or have your passkey, nothing is lost: use that.', zh: '如果你还在另一个浏览器上登录着，或者有通行密钥，就什么都没丢：用它们就行。' },
          { en: 'Otherwise you can reset your key. Your GitHub account stays the same, but your chats start empty and people have to invite you again.', zh: '否则可以重置密钥。你的 GitHub 账号不变，但聊天会清空，别人需要重新邀请你。' },
        ],
      },
    ],
  },
  {
    title: { en: 'Privacy', zh: '隐私' },
    items: [
      {
        id: 'read',
        q: { en: 'Who can read my messages?', zh: '谁能读到我的消息？' },
        a: [
          { en: 'Only the people in the chat. Messages, pictures, files, and a group’s name and picture are encrypted before they leave your browser. GitHub stores them but can’t read them.', zh: '只有聊天里的人。消息、图片、文件以及群组的名称和头像，在离开你的浏览器之前都已加密。GitHub 负责存储，但读不到内容。' },
        ],
      },
      {
        id: 'see',
        q: { en: 'What can others see?', zh: '别人能看到什么？' },
        a: [
          { en: 'GitHub sees which chat repos exist, who has access to them and when something is written.', zh: 'GitHub 能看到有哪些聊天仓库、谁有访问权限，以及什么时候有写入。' },
          { en: 'The public sees only your public key, in your keyhold-id repo. Chat repos are private and have random names.', zh: '公众只能看到你在 keyhold-id 仓库里的公钥。聊天仓库是私有的，名字是随机的。' },
        ],
      },
      {
        id: 'server',
        q: { en: 'Is there a server?', zh: '有服务器吗？' },
        a: [
          { en: 'A small one, which signs you in with GitHub and passes invitations along. It never sees your messages or your keys.', zh: '只有一个很小的服务器，负责用 GitHub 登录和转交邀请。它看不到你的消息和密钥。' },
        ],
      },
    ],
  },
  {
    title: { en: 'Known limits', zh: '已知限制' },
    items: [
      {
        id: 'members',
        q: { en: 'Who is in a chat can be read from its repo', zh: '聊天成员可以从仓库里看到' },
        a: [
          { en: 'Messages are encrypted, but the list of who is in a chat is not, and neither is its history of who joined, left or was removed. GitHub and everyone who is or was in the chat can read it. The public can’t.', zh: '消息是加密的，但聊天的成员名单不加密，谁加入、离开或被移除的记录也不加密。GitHub 以及现在或曾经在聊天里的人都能看到。公众看不到。' },
          { en: 'It stays readable so that a new member or a new browser can join without waiting for someone else to be online.', zh: '保持可读，是为了让新成员或新浏览器不用等别人在线就能加入。' },
        ],
      },
      {
        id: 'removal',
        q: { en: 'A message right after someone is removed', zh: '刚移除某人后发出的消息' },
        a: [
          { en: 'For about 20 seconds after someone is removed from a group on another browser, a message you send can still be encrypted for them. The normal app throws such messages away; only a modified app could keep them.', zh: '在另一个浏览器上把某人移出群组后的大约 20 秒内，你发出的消息仍可能为对方加密。正常的应用会丢弃这类消息，只有被改过的应用才可能留下它们。' },
        ],
      },
      {
        id: 'late',
        q: { en: 'Messages can take a few seconds', zh: '消息可能会晚几秒' },
        a: [
          { en: 'The app checks GitHub for new messages every few seconds instead of being told at once, and less often in a tab you aren’t looking at.', zh: '应用每隔几秒去 GitHub 查一次新消息，而不是即时收到通知；在你没看的标签页里，查得更少。' },
        ],
      },
      {
        id: 'tab',
        q: { en: 'One tab at a time', zh: '一次只能在一个标签页里使用' },
        a: [
          { en: 'Each browser runs your account in one tab or window. To move it, press Use here in the other tab.', zh: '每个浏览器只在一个标签页或窗口里运行你的账号。要换到别的标签页，在那里点“在这里使用”。' },
        ],
      },
    ],
  },
];

const pick = (x: Text, l: Lang) => (l === 'zh' && x.zh) || x.en;

/** The help page. `back` is where its back link goes. */
export function Help({ back = '#/' }: { back?: string }) {
  return (
    <div className="page help-page">
      <GuideCorner help={false} />
      <div className="narrow help">
        <a href={back} className="back-link">{Icon.back()} {t('Back')}</a>
        <h1>{t('Help')}</h1>
        <HelpList />
      </div>
    </div>
  );
}

/** The questions and answers, in groups: the help page before sign-in, and Settings > Help. */
export function HelpList() {
  const l = useLang();
  const [open, setOpen] = useState<string>();
  return (
    <div className="help">
        {HELP.map((s) => (
          <section key={s.title.en} className="help-section">
            <h2 className="contacts-h">{pick(s.title, l)}</h2>
            <div className="box">
              {s.items.map((it) => (
                <details key={it.id} className="help-item" open={open === it.id} onToggle={(e) => {
                  const now = (e.currentTarget as HTMLDetailsElement).open;
                  if (now) setOpen(it.id);
                  else if (open === it.id) setOpen(undefined);
                }}>
                  <summary><span>{pick(it.q, l)}</span><span className="help-chev">{Icon.chevron()}</span></summary>
                  <div className="help-answer">
                    {it.a.map((p, i) => <p key={i}>{pick(p, l)}</p>)}
                  </div>
                </details>
              ))}
            </div>
          </section>
        ))}
    </div>
  );
}

/** For tests: every question and answer in each language. */
export const helpText = () => HELP;

/**
 * Top right of the welcome, setup and help screens: the other language, one tap away, and the
 * round "?" that opens the help page. Signed in, the language lives in Settings.
 */
export function GuideCorner({ help = true }: { help?: boolean }) {
  const l = useLang();
  const other: Lang = l === 'zh' ? 'en' : 'zh';
  return (
    <div className="guide-corner">
      <button type="button" className="btn ghost small" onClick={() => setLang(other)} lang={other === 'zh' ? 'zh-CN' : 'en'} title={t('Language')}>
        {Icon.globe()} {other === 'zh' ? '中文' : 'English'}
      </button>
      {help && <a href="#/help" className="btn icon ghost round-help" aria-label={t('Help')} title={t('Help')}>{Icon.help()}</a>}
    </div>
  );
}

