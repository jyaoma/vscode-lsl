integer conditionDie = 1;


default
{
    state_entry()
    {                
        if (conditionDie)
        {
            llOwnerSay("Moving to dead state");
            state dead;
        }
    }
}

//-------------------

#include "zLib.lsl"