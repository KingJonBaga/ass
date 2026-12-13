"""General pregnancy information shown to mothers: what happens each week, and nutrition tips.

This is general health information, the same for everyone. It is not advice about one mother's
pregnancy: sizes are averages, every baby grows at its own pace, and the care team is the source
of advice about her own care.

Sizes: up to week 19 the length is crown to rump (head to bottom); from week 20 it is crown to heel.
"""

# week: (compared with, length, weight, the baby this week, for you this week)
WEEKS = {
    4: ("a poppy seed", "0.1 cm", "", "The fertilised egg has settled in the womb, and the placenta is starting to form.",
        "A missed period is often the first sign. Start or keep taking folic acid."),
    5: ("a sesame seed", "0.2 cm", "", "The brain, spinal cord and heart are beginning to form.",
        "Tiredness, sore breasts and needing to pee more often are common now."),
    6: ("a lentil", "0.4 cm", "", "A tiny heart has started to beat.",
        "Morning sickness may start. Small, frequent meals can help."),
    7: ("a blueberry", "1 cm", "", "Small buds that will become arms and legs are growing.",
        "If you have not had your first prenatal check-up yet, book one at the health center."),
    8: ("a raspberry", "1.6 cm", "1 g", "Fingers and toes are starting to form.",
        "Keep taking the iron with folic acid tablets your health worker gives you."),
    9: ("a grape", "2.3 cm", "2 g", "All the main organs have started to form.",
        "Mood changes are common. Talk to someone you trust about how you feel."),
    10: ("a strawberry", "3 cm", "4 g", "The baby is now called a fetus. Tiny nails are forming.",
         "Your clothes may start to feel tighter around the waist."),
    11: ("a fig", "4 cm", "7 g", "The baby can open and close their hands.",
         "Drink plenty of clean water and rest when you can."),
    12: ("a lime", "5.4 cm", "14 g", "The baby is moving, although you cannot feel it yet.",
         "For many women, nausea starts to ease around now."),
    13: ("a lemon", "7.4 cm", "23 g", "The vocal cords are forming.", "This is the last week of the first trimester."),
    14: ("a peach", "8.7 cm", "43 g", "The baby can squint and frown.",
         "Welcome to the second trimester. Many women feel more energy now."),
    15: ("an apple", "10 cm", "70 g", "The baby's bones are getting harder.",
         "Keep going to your prenatal check-ups, even when you feel well."),
    16: ("an avocado", "11.6 cm", "100 g", "The baby's eyes can move slowly.",
         "Light activity such as walking is good for most women. Ask your health worker what suits you."),
    17: ("a pear", "13 cm", "140 g", "Fat is starting to build up under the baby's skin.",
         "Your body needs a little more food now: about one extra healthy snack a day."),
    18: ("a bell pepper", "14 cm", "190 g", "The baby can hear sounds.",
         "You may start to feel the first flutters of movement soon."),
    19: ("a mango", "15 cm", "240 g", "A protective coating, called vernix, covers the baby's skin.",
         "Lying on your side can be more comfortable as your bump grows."),
    20: ("a banana", "25.6 cm", "300 g", "The baby swallows and practises using the digestive system.",
         "You are halfway there."),
    21: ("a carrot", "26.7 cm", "360 g", "The baby's movements are getting stronger.",
         "Eat foods with iron, such as fish, eggs, beans and green leafy vegetables."),
    22: ("a small papaya", "27.8 cm", "430 g", "Eyebrows and eyelids are formed.",
         "Some swelling of the feet is common. Sudden swelling of the face or hands needs a check-up."),
    23: ("a grapefruit", "28.9 cm", "500 g", "The baby's hearing is getting sharper. Talk and sing to your baby.",
         "Rest with your feet up when you can."),
    24: ("an ear of corn", "30 cm", "600 g", "The baby's lungs are developing.",
         "Ask your health worker about the tests usually done around this time."),
    25: ("a cauliflower", "34.6 cm", "660 g", "The baby is gaining weight and filling out.",
         "Back aches are common. Wear comfortable shoes and lift things carefully."),
    26: ("a head of lettuce", "35.6 cm", "760 g", "The baby's eyes are starting to open.",
         "Keep using iodized salt and taking your iron with folic acid."),
    27: ("a cabbage", "36.6 cm", "875 g", "The baby sleeps and wakes in a regular pattern.",
         "This is the last week of the second trimester."),
    28: ("an eggplant", "37.6 cm", "1 kg", "The baby can blink.",
         "Welcome to the third trimester. Notice your baby's movements every day."),
    29: ("a butternut squash", "38.6 cm", "1.2 kg", "The baby's muscles and lungs keep maturing.",
         "If your baby moves less than usual, go to the health facility the same day."),
    30: ("a large cucumber", "39.9 cm", "1.3 kg", "The baby's brain is growing quickly.",
         "Eat smaller meals more often if you feel full quickly or have heartburn."),
    31: ("a coconut", "41 cm", "1.5 kg", "The baby can turn their head from side to side.",
         "Start planning where you will give birth and how you will get there."),
    32: ("a singkamas (jicama)", "42.4 cm", "1.7 kg", "The baby's fingernails and toenails have grown.",
         "Rest on your side, not flat on your back, when you lie down."),
    33: ("a pineapple", "43.7 cm", "1.9 kg", "The bones are hardening, but the skull stays soft for birth.",
         "Ask your midwife about breastfeeding at your next visit."),
    34: ("a melon", "45 cm", "2.1 kg", "The baby's lungs are well developed.",
         "Save the phone numbers you need for the day of the birth."),
    35: ("a honeydew melon", "46 cm", "2.4 kg", "There is less room to move, but you should still feel regular movements.",
         "Go to your check-ups as planned. They may be more frequent now."),
    36: ("a large papaya", "47.4 cm", "2.6 kg", "The baby may move into a head-down position.",
         "Pack your bag for the birth: clothes for you and the baby, and your health records."),
    37: ("a winter melon", "48.6 cm", "2.9 kg", "Your baby is now early term.",
         "Learn the signs of labour, and when to go to the facility."),
    38: ("a small pumpkin", "49.8 cm", "3.1 kg", "The baby is practising breathing and sucking.",
         "Rest when you can, and keep your bag by the door."),
    39: ("a small watermelon", "50.7 cm", "3.3 kg", "The baby is ready to be born.",
         "If your water breaks or you bleed, go to the facility straight away."),
    40: ("a watermelon", "51 cm", "3.5 kg", "This is your due-date week. Only a few babies arrive exactly on the day.",
         "Keep going to your check-ups. Your care team will talk with you about what happens next."),
}

PAST_DUE = ("a watermelon", "51 cm", "3.5 kg", "Your baby is now past the due date.",
            "Keep going to your check-ups. Your care team will talk with you about what happens next.")

GENERAL_TIPS = [
    "Eat a mix of foods at every meal: rice or root crops for energy, fish, eggs, beans or meat to grow, "
    "and vegetables and fruit to stay healthy.",
    "Take the iron with folic acid tablets your health worker gives you, every day.",
    "Use iodized salt.",
    "Drink plenty of clean water.",
    "Do not drink alcohol or smoke, and stay away from cigarette smoke.",
    "Limit coffee and other drinks with caffeine.",
    "Take medicine, herbal remedies or supplements only if your health worker or doctor says they are safe.",
]

TRIMESTER_TIPS = {
    1: ["If you feel sick, eat small meals often. Plain crackers or bread can help.",
        "Folic acid matters most now, for the baby's brain and spine.",
        "Go to your first prenatal check-up as early as you can."],
    2: ["Your body needs a little more food now: about one extra healthy snack a day.",
        "Eat calcium-rich foods: milk, small fish eaten with the bones such as dilis, malunggay and green leafy vegetables.",
        "Stay active with light exercise such as walking, unless your health worker advises otherwise."],
    3: ["Eat smaller meals more often if you feel full quickly or have heartburn.",
        "Rest on your side when you lie down.",
        "Notice your baby's movements every day, and get ready for breastfeeding."],
    "postpartum": ["Give your baby only breast milk, no water or other milk, for the first 6 months.",
                   "Eat well and drink plenty of water while you breastfeed.",
                   "Keep taking iron tablets for as long as your health worker advises.",
                   "Go to all your postnatal check-ups, including the one in the first week after birth.",
                   "Ask your health worker about family planning."],
}

CHECKUP_ADVICE = ("Go to all your prenatal check-ups, even when you feel well. The World Health Organization "
                  "recommends at least eight check-ups during pregnancy.")

POSTPARTUM_WARNING_SIGNS = [
    "Heavy bleeding",
    "Fever",
    "Severe headache or blurred vision",
    "Convulsions or fainting",
    "Bad-smelling discharge",
    "Pain, redness or swelling in one leg",
    "Difficulty breathing",
]


def week_info(weeks):
    """The weekly update for a week of pregnancy, or None before week 4."""
    if weeks is None or weeks < 4:
        return None
    size, length, weight, baby, you = WEEKS.get(weeks, PAST_DUE if weeks > 40 else WEEKS[4])
    return {"week": weeks, "size": size, "length": length, "weight": weight, "baby": baby, "you": you}


def tips_for(trimester):
    """Nutrition tips for a trimester (1, 2 or 3) or for after the birth ('postpartum')."""
    specific = TRIMESTER_TIPS.get(trimester, [])
    general = [] if trimester == "postpartum" else GENERAL_TIPS
    return specific + general
