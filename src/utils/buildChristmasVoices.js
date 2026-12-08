/**
 * WHAT: Offline authoring of the fixed, free Christmas character voice pack.
 * WHY: Student clicks must never call a paid service, disclose names, or start
 * unbounded speech generation. Only reviewed generic lines become public audio.
 * HOW: Run local Apache-2.0 Kokoro with MIT kokoro-onnx, encode cached MP3 clips,
 * and write a versioned registry with hashes, duration and a mouth envelope.
 */
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const profiles = {
  santa: {name:'Santa', voice:'bm_george', language:'en-gb', speed:.92},
  snowdrop: {name:'Snowdrop', voice:'af_heart', language:'en-us', speed:1.0},
  pip: {name:'Jingles', voice:'am_puck', language:'en-us', speed:1.03},
  fern: {name:'Holly', voice:'bf_emma', language:'en-gb', speed:.98},
};
const dialogue = {
 santa: {
  happy:'Ho, ho, ho! Hello there. It is lovely to see you. A little Christmas magic, and a lovely day of learning!',
  happy2:'Well, hello again! What a lovely surprise. I hope your day is full of small steps and big smiles.',
  busy:'Oh, hello again. I am just finishing a little Christmas job. Give me a moment, and I will be right with you.',
  surprised:'Oh! Well, that was a surprise. You nearly caught me daydreaming about mince pies!',
  annoyed:'Oh dear, so much snow and so little time. One tiny moment, please. These presents will not deliver themselves!',
  grumpy:'Even Santa needs a tiny break sometimes. I will finish this job, and then we can have a lovely chat.',
  space:'I am going to finish my work over here. I will be back with a smile. Ho, ho, ho!',
  help:'Of course, little helpers. Let us lift it together. One, two, three. That is what Christmas teamwork is all about!',
  delivery:'Wonderful work, little helpers. Could you take those presents to the next room, please? Thank you very much.',
  carrot:'A little carrot for our little friend. There you are, Snowdrop. Leave some ribbon for the elves!',
  decorate:'One more star, and that tree will look splendid. Well done, team. It is beginning to feel like Christmas.',
  achievement:'Lovely effort! Another small step completed. You can be proud of the work you have done today.',
 },
 snowdrop:{
  happy:'Oh, hello there! Have you seen where the elves put my Christmas present? I am only having a little look.',
  happy2:'Hello, my friend. I found a lovely snowy corner. Shall we have a quiet little Christmas moment?',
  busy:'Shh, do not tell the elves where I am hiding. I am investigating this very interesting present.',
  surprised:'Oh! What was that? I thought this present was a carrot. Perhaps I had better ask Holly.',
  annoyed:'One little hop, and then a little rest. Even a busy bunny needs a quiet moment sometimes.',
  grumpy:'I am going to find a cosy corner. You carry on with your lovely learning. I will be back soon.',
  space:'A little hop over here, and a little snooze beside the tree. See you in a moment, my friend.',
  help:'This ribbon is very interesting. Oh, sorry, Jingles! I will leave your present just over here.',
 },
 pip:{
  happy:'Hello there! I am Jingles. Special delivery! This present is a surprise, so no peeking just yet.',
  happy2:'Hello again, my friend! I have a very important Christmas job. Holly says I must not drop this one.',
  busy:'I am a little busy right now. Santa is waiting for these presents, and I have quite a few to deliver.',
  surprised:'Oh! I nearly dropped my present. That was close. I think I had better use both hands this time.',
  annoyed:'One moment, please. I am trying to remember where this present belongs. Holly, could you give me a hand?',
  grumpy:'I think I need to find Santa. This present is a little heavier than I expected. Back in a moment!',
  space:'Time to find Santa and finish this delivery. I will come back when my hands are free. See you soon!',
  help:'Holly? Could you give me a hand with this present? It is a little heavier than I expected.',
  delivery:'Of course, Santa! We are on our way. Come on, Holly. Let us take this present to the next room.',
  carrot:'Hey, little bunny! That is not where the present belongs. Come along, Snowdrop. Leave the ribbon for us.',
  decorate:'Holly, shall we put one more star on this tree? I think Santa will be very pleased with our work.',
 },
 fern:{
  happy:'A little hello from me. I am Holly. This present is a surprise, and I am finding just the right place for it.',
  happy2:'Hello again! It is lovely to see you. Jingles and I are making everything ready for Christmas.',
  busy:'I am helping Santa with these decorations. Just one moment, please. I want to get this little star in the right place.',
  surprised:'Oh, Jingles! What have you done now? Never mind. We can sort this present out together.',
  annoyed:'One tiny moment. I have a little Christmas job to finish. Then I can stop and say a proper hello.',
  grumpy:'A quiet little break would be lovely. I will find Santa, finish my job, and come back with a smile.',
  space:'I am off to help Santa now. Keep going with your lovely work. I will see you again in a little while.',
  help:'Oh, Jingles. Come on, then. You take that side, and I will take this side. We can move it together.',
  delivery:'There we are. Safely delivered. Thank you, Jingles. Now, let us find the next present for Santa.',
  decorate:'That looks lovely. A little star here, and a bell over there. Christmas teamwork makes a big difference.',
 }
};
function main() {
 const modelDir=process.env.KOKORO_MODEL_DIR;
 const python=process.env.KOKORO_PYTHON;
 if(!modelDir || !python) throw new Error('Set KOKORO_MODEL_DIR and KOKORO_PYTHON to local installed files. No cloud provider is supported.');
 const output=path.resolve(__dirname,'../../../focus_mission_app/assets/sounds/christmas/voices');
 const lines=[];
 for(const [actor,entries] of Object.entries(dialogue))for(const [emotion,text] of Object.entries(entries))lines.push({id:actor+'_'+emotion,actor,emotion,text,...profiles[actor]});
 fs.mkdirSync(output,{recursive:true});
 const input=path.join(modelDir,'focus-lines.json');fs.writeFileSync(input,JSON.stringify({lines,output,modelDir}));
 // WHY: No shell interpolation, credentials, student input, network or runtime
 // inference. The bounded generic source list is the only generation input.
 const script=String.raw`
import json, sys, os, hashlib, subprocess
import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro
cfg=json.load(open(sys.argv[1])); out=cfg['output']; md=cfg['modelDir']
k=Kokoro(os.path.join(md,'kokoro-v1.0.onnx'),os.path.join(md,'voices-v1.0.bin'))
records=[]
for line in cfg['lines']:
 dest=os.path.join(out,line['id']+'.mp3'); wav=os.path.join(md,line['id']+'.wav')
 samples,rate=k.create(line['text'],voice=line['voice'],speed=line['speed'],lang=line['language'])
 samples=np.asarray(samples,dtype=np.float32)
 # Light peak normalisation and edge fades; never manufacture laughs/breathing.
 peak=max(float(np.max(np.abs(samples))),0.01); samples=samples*min(1.0,0.82/peak)
 edge=min(240,len(samples)//2); samples[:edge]*=np.linspace(0,1,edge); samples[-edge:]*=np.linspace(1,0,edge)
 sf.write(wav,samples,rate)
 subprocess.run(['ffmpeg','-y','-loglevel','error','-i',wav,'-ac','1','-b:a','64k',dest],check=True)
 step=int(rate/10); env=[round(min(1,float(np.sqrt(np.mean(samples[i:i+step]**2)))*8),3) for i in range(0,len(samples),step)]
 records.append(dict(line,asset='sounds/christmas/voices/'+line['id']+'.mp3',duration=round(len(samples)/rate,3),envelope=env,sha256=hashlib.sha256(open(dest,'rb').read()).hexdigest()))
 print(line['id'],records[-1]['duration'],flush=True)
json.dump(dict(version='kokoro-free-v1',provider='Kokoro 82M v1.0, locally generated',license='Apache-2.0 model; MIT inference',generationCost=0,personalData=False,lines=records),open(os.path.join(out,'manifest.json'),'w'),indent=2)
`;
 const result=spawnSync(python,['-c',script,input],{stdio:'inherit',env:{...process.env,OMP_NUM_THREADS:'2'}});
 if(result.status!==0)throw new Error('Local voice generation did not complete. No provider fallback is allowed.');
}
if(require.main===module)main();
module.exports={profiles,dialogue};
